import { Plus } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, type CustomModel } from "../api";
import { Badge } from "../catalyst/badge";
import { Button } from "../catalyst/button";
import { Dialog, DialogActions, DialogBody, DialogDescription, DialogTitle } from "../catalyst/dialog";
import { Description, ErrorMessage, Field, FieldGroup, Label } from "../catalyst/fieldset";
import { Subheading } from "../catalyst/heading";
import { Input, InputGroup } from "../catalyst/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { Text } from "../catalyst/text";
import { fmtNum } from "../format";

/** Same alias groups as the Worker (src/pricing/simple.ts); used to read prices back for display. */
const ALIASES = {
  input: ["input", "input_tokens", "prompt_tokens", "input_text"],
  output: ["output", "output_tokens", "completion_tokens", "output_text"],
  cache_read: ["cache_read_input_tokens", "input_cache_read", "input_cached_tokens", "cache_read", "cached_tokens"],
  cache_write: ["cache_creation_input_tokens", "input_cache_creation", "cache_write_tokens", "input_cache_write_tokens", "cache_write"],
} as const;
type PriceKey = keyof typeof ALIASES;
const LABELS: Record<PriceKey, string> = {
  input: "Input",
  output: "Output",
  cache_read: "Cache read",
  cache_write: "Cache write",
};

function pick(prices: Record<string, number>, key: PriceKey): number | undefined {
  const alias = ALIASES[key].find((a) => prices[a] !== undefined);
  return alias ? prices[alias] : undefined;
}

function perMillion(v: number | undefined): string {
  if (v === undefined) return "–";
  const m = v * 1e6;
  return `$${m === 0 || m >= 0.01 ? m.toFixed(2) : Number(m.toPrecision(2))}`;
}

function defaultTier(m: CustomModel) {
  return m.tiers.find((t) => t.isDefault) ?? m.tiers[0];
}

interface Draft {
  id: string | null;
  modelName: string;
  matchPattern: string;
  prices: Record<PriceKey, string>;
}

const EMPTY_PRICES: Record<PriceKey, string> = { input: "", output: "", cache_read: "", cache_write: "" };

function draftFrom(m: CustomModel): Draft {
  const prices = defaultTier(m)?.prices ?? {};
  const out = { ...EMPTY_PRICES };
  for (const k of Object.keys(ALIASES) as PriceKey[]) {
    const v = pick(prices, k);
    if (v !== undefined) out[k] = String(Number((v * 1e6).toPrecision(10)));
  }
  return { id: m.id, modelName: m.model_name, matchPattern: m.match_pattern, prices: out };
}

function ModelPriceDialog({ projectId, draft, onClose }: { projectId: string; draft: Draft | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<Draft | null>(draft);
  const [lastDraft, setLastDraft] = useState<Draft | null>(draft);
  if (draft !== lastDraft) {
    setLastDraft(draft);
    setForm(draft);
  }
  const save = useMutation({
    mutationFn: async (f: Draft) => {
      const prices: Record<string, number> = {};
      for (const k of Object.keys(f.prices) as PriceKey[]) {
        const raw = f.prices[k].trim();
        if (raw !== "") prices[k] = Number(raw) / 1e6;
      }
      const body = { modelName: f.modelName.trim(), matchPattern: f.matchPattern.trim() || undefined, prices };
      return f.id ? api.updateModel(projectId, f.id, body) : api.createModel(projectId, body);
    },
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["models", projectId] }),
        qc.invalidateQueries({ queryKey: ["unpriced", projectId] }),
      ]);
      onClose();
    },
  });
  const invalidPrice = form
    ? (Object.keys(form.prices) as PriceKey[]).find((k) => form.prices[k].trim() !== "" && !(Number(form.prices[k]) >= 0))
    : undefined;

  return (
    <Dialog open={draft !== null} onClose={onClose} size="xl">
      {form ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!invalidPrice) save.mutate(form);
          }}
        >
          <DialogTitle>{form.id ? "Edit model price" : "Add model price"}</DialogTitle>
          <DialogDescription>
            Applies to new LLM calls in this project. Costs already recorded are not recalculated.
          </DialogDescription>
          <DialogBody>
            <FieldGroup>
              <Field>
                <Label>Model name</Label>
                <Input
                  autoFocus={!form.id}
                  value={form.modelName}
                  onChange={(e) => setForm({ ...form, modelName: e.target.value })}
                  placeholder="gemini-4-hydrogen"
                />
              </Field>
              <Field>
                <Label>Match pattern</Label>
                <Description>
                  Regular expression tested against the model name on each call. Leave empty to match this exact name
                  (case-insensitive).
                </Description>
                <Input
                  className="font-mono"
                  value={form.matchPattern}
                  onChange={(e) => setForm({ ...form, matchPattern: e.target.value })}
                  placeholder="(?i)^gemini-4-hydrogen(-.*)?$"
                />
              </Field>
              <div className="grid gap-6 sm:grid-cols-2">
                {(Object.keys(LABELS) as PriceKey[]).map((k) => (
                  <Field key={k}>
                    <Label>{LABELS[k]}</Label>
                    <Description>USD per 1M tokens</Description>
                    <InputGroup>
                      <span data-slot="icon" className="text-body-sm text-muted-foreground">
                        $
                      </span>
                      <Input
                        inputMode="decimal"
                        value={form.prices[k]}
                        onChange={(e) => setForm({ ...form, prices: { ...form.prices, [k]: e.target.value } })}
                        invalid={invalidPrice === k}
                      />
                    </InputGroup>
                  </Field>
                ))}
              </div>
              {save.isError ? <ErrorMessage>{(save.error as Error).message}</ErrorMessage> : null}
            </FieldGroup>
          </DialogBody>
          <DialogActions>
            <Button plain onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!form.modelName.trim() || Boolean(invalidPrice) || save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogActions>
        </form>
      ) : null}
    </Dialog>
  );
}

export function ModelPrices({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const models = useQuery({ queryKey: ["models", projectId], queryFn: () => api.models(projectId) });
  const unpriced = useQuery({ queryKey: ["unpriced", projectId], queryFn: () => api.unpricedModels(projectId) });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<CustomModel | null>(null);
  const remove = useMutation({
    mutationFn: (m: CustomModel) => api.deleteModel(projectId, m.id),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["models", projectId] });
      setDeleting(null);
    },
  });
  const newDraft = (modelName = ""): Draft => ({ id: null, modelName, matchPattern: "", prices: { ...EMPTY_PRICES } });
  const rows = models.data?.data ?? [];

  return (
    <section>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <Subheading>Model prices</Subheading>
          <Text>
            Prices for models that aren't in the built-in list, or that override it. Checked before the built-in list,
            which refreshes weekly from Langfuse's.
          </Text>
        </div>
        <Button outline onClick={() => setDraft(newDraft())}>
          <Plus />
          Add model price
        </Button>
      </div>

      {unpriced.data && unpriced.data.data.length > 0 ? (
        <div className="mt-6 rounded-xl border border-warning-edge bg-warning-subtle px-4 py-3">
          <div className="text-subheading text-warning-foreground">
            Models with no price in the last {unpriced.data.days} days
          </div>
          <ul className="mt-2 space-y-1">
            {unpriced.data.data.map((u) => (
              <li key={u.model} className="flex flex-wrap items-center justify-between gap-2 text-body-sm">
                <span>
                  <span className="font-mono text-xs">{u.model}</span>
                  <span className="ml-2 text-muted-foreground">
                    {fmtNum(u.generations)} {u.generations === 1 ? "call" : "calls"} · {fmtNum(u.total_tokens)} tokens
                    counted at $0
                  </span>
                </span>
                <Button plain onClick={() => setDraft(newDraft(u.model))}>
                  Add price
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {rows.length === 0 && models.isSuccess ? (
        <Text className="mt-4">No custom prices. Built-in prices cover Anthropic, OpenAI, Google and most other providers.</Text>
      ) : null}
      {rows.length > 0 ? (
        <Table dense className="mt-4">
          <TableHead>
            <TableRow>
              <TableHeader>Model</TableHeader>
              <TableHeader>Match pattern</TableHeader>
              {(Object.keys(LABELS) as PriceKey[]).map((k) => (
                <TableHeader key={k} className="text-right">
                  {LABELS[k]}
                </TableHeader>
              ))}
              <TableHeader className="text-right">
                <span className="sr-only">Actions</span>
              </TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map((m) => {
              const prices = defaultTier(m)?.prices ?? {};
              return (
                <TableRow key={m.id}>
                  <TableCell className="font-medium">
                    {m.model_name}
                    {m.tiers.length > 1 ? <Badge className="ml-2">{m.tiers.length} tiers</Badge> : null}
                  </TableCell>
                  <TableCell className="max-w-56 truncate font-mono text-xs text-muted-foreground">{m.match_pattern}</TableCell>
                  {(Object.keys(LABELS) as PriceKey[]).map((k) => (
                    <TableCell key={k} className="text-right">
                      {perMillion(pick(prices, k))}
                    </TableCell>
                  ))}
                  <TableCell className="text-right whitespace-nowrap">
                    {m.project_id ? (
                      <>
                        <Button plain onClick={() => setDraft(draftFrom(m))}>
                          Edit
                        </Button>
                        <Button plain onClick={() => setDeleting(m)}>
                          Delete
                        </Button>
                      </>
                    ) : (
                      <Badge>Global</Badge>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : null}
      <Text className="mt-2 text-caption">Prices per 1M tokens.</Text>

      <ModelPriceDialog projectId={projectId} draft={draft} onClose={() => setDraft(null)} />

      <Dialog open={deleting !== null} onClose={() => setDeleting(null)}>
        <DialogTitle>Delete the price for {deleting?.model_name}?</DialogTitle>
        <DialogDescription>
          New calls to this model fall back to the built-in price, or $0 if there is none. Recorded costs don't change.
        </DialogDescription>
        <DialogActions>
          <Button plain onClick={() => setDeleting(null)}>
            Cancel
          </Button>
          <Button color="red" onClick={() => deleting && remove.mutate(deleting)} disabled={remove.isPending}>
            Delete
          </Button>
        </DialogActions>
      </Dialog>
    </section>
  );
}
