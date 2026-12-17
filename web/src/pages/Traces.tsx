import { MagnifyingGlassIcon } from "@heroicons/react/16/solid";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { Heading } from "../catalyst/heading";
import { Input, InputGroup } from "../catalyst/input";
import { Select } from "../catalyst/select";
import { Switch, SwitchField } from "../catalyst/switch";
import { Label } from "../catalyst/fieldset";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { useProject } from "../components/layout";
import { TracesTable } from "../components/traces-table";
import { EmptyState, ErrorState, LoadingState, TypeBadge } from "../components/ui";
import { RangePicker, useRange } from "../components/time-range";
import { fmtRelative, fmtTime, fmtUsd } from "../format";

/** Keyword hits come back with «…» around the matched terms. */
function Snippet({ text }: { text: string }) {
  const parts = text.split(/(«[^»]*»)/g);
  return (
    <span>
      {parts.map((p, i) =>
        p.startsWith("«") ? (
          <mark key={i} className="rounded-sm bg-amber-400/30 px-0.5 text-inherit dark:bg-amber-400/20">
            {p.slice(1, -1)}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </span>
  );
}

function SearchResults({ projectId, q, mode }: { projectId: string; q: string; mode: "keyword" | "semantic" }) {
  const results = useQuery({ queryKey: ["search", projectId, q, mode], queryFn: () => api.search({ projectId, q, mode }) });
  if (results.isLoading) return <LoadingState label="Searching…" />;
  if (results.error) return <ErrorState error={results.error} />;
  const rows = results.data?.data ?? [];
  if (results.data?.error) return <ErrorState error={results.data.error} />;
  if (rows.length === 0) return <EmptyState title="No matches">Search covers the last 14 days of traces.</EmptyState>;
  return (
    <Table dense className="mt-4 [--gutter:--spacing(6)] lg:[--gutter:--spacing(10)]">
      <TableHead>
        <TableRow>
          <TableHeader>Time</TableHeader>
          <TableHeader>Observation</TableHeader>
          <TableHeader>{mode === "keyword" ? "Match" : "Similarity"}</TableHeader>
          <TableHeader className="text-right">Cost</TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {rows.map((r) => (
          <TableRow
            key={`${r.span_id}`}
            href={`/project/${projectId}/traces/${r.trace_id}?observation=${r.span_id}`}
            title={r.name}
          >
            <TableCell className="whitespace-nowrap text-zinc-500" title={fmtTime(r.start_ms)}>
              {fmtRelative(r.start_ms)}
            </TableCell>
            <TableCell className="max-w-64">
              <div className="flex min-w-0 items-center gap-2">
                <TypeBadge type={r.type} />
                <span className="truncate font-medium">{r.name}</span>
              </div>
            </TableCell>
            <TableCell className="max-w-xl text-sm/5 whitespace-normal text-zinc-600 dark:text-zinc-400">
              {mode === "keyword" ? <Snippet text={r.snippet ?? ""} /> : `${Math.round((r.score ?? 0) * 100)}%`}
            </TableCell>
            <TableCell className="text-right">{fmtUsd(r.total_cost)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function TracesPage() {
  const { projectId } = useProject();
  const range = useRange("7d");
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const mode = params.get("mode") === "semantic" ? "semantic" : "keyword";
  const errorsOnly = params.get("errors") === "1";
  const [draft, setDraft] = useState(q);

  const update = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
        return next;
      },
      { replace: true },
    );

  return (
    <>
      <Heading>Traces</Heading>
      <div className="mt-6 flex flex-wrap items-center gap-4">
        <form
          className="min-w-64 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            update({ q: draft.trim() || null });
          }}
        >
          <InputGroup>
            <MagnifyingGlassIcon />
            <Input
              name="q"
              placeholder={mode === "semantic" ? "Describe what you're looking for…" : "Search inputs, outputs and errors…"}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </InputGroup>
        </form>
        <div>
          <Select aria-label="Search mode" value={mode} onChange={(e) => update({ mode: e.target.value === "semantic" ? "semantic" : null })}>
            <option value="keyword">Keyword</option>
            <option value="semantic">Semantic</option>
          </Select>
        </div>
        {!q ? (
          <>
            <div className="min-w-0 max-w-full">
              <RangePicker range={range} />
            </div>
            <SwitchField>
              <Label>Errors only</Label>
              <Switch checked={errorsOnly} onChange={(v) => update({ errors: v ? "1" : null })} color="red" />
            </SwitchField>
          </>
        ) : null}
      </div>

      {q ? (
        <SearchResults projectId={projectId} q={q} mode={mode} />
      ) : (
        <TracesTable
          filter={{ projectId, from: range.from, to: range.to, errorsOnly }}
          empty={<EmptyState title="No traces in this time range">Traces are kept for 14 days; usage totals are kept forever.</EmptyState>}
        />
      )}
    </>
  );
}
