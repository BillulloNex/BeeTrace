import { ChevronRight, Plus } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, type NewKeys, type Project } from "../api";
import { Badge } from "../catalyst/badge";
import { Button } from "../catalyst/button";
import { Dialog, DialogActions, DialogBody, DialogTitle } from "../catalyst/dialog";
import { ErrorMessage, Field, Label } from "../catalyst/fieldset";
import { Heading } from "../catalyst/heading";
import { Input } from "../catalyst/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { Text } from "../catalyst/text";
import { NewKeysDialog } from "../components/keys";
import { useProjects, useRetire } from "../components/layout";
import { EmptyState, ErrorState, LoadingState } from "../components/ui";
import { fmtNum, fmtRelative, fmtUsd } from "../format";

const DAY = 86_400_000;

type Usage = { cost: number; tokens: number; calls: number };

function ProjectsTable({
  projects,
  usage,
  retired = false,
  pending,
  onToggle,
}: {
  projects: Project[];
  /** Undefined while loading. */
  usage: Map<string, Usage> | undefined;
  retired?: boolean;
  pending: boolean;
  onToggle: (p: Project) => void;
}) {
  return (
    <Table className="mt-6">
      <TableHead>
        <TableRow>
          <TableHeader>Name</TableHeader>
          <TableHeader className="text-right">Cost (30d)</TableHeader>
          <TableHeader className="text-right">Tokens (30d)</TableHeader>
          <TableHeader className="text-right">LLM calls (30d)</TableHeader>
          <TableHeader className="text-right">Recent traces</TableHeader>
          <TableHeader>Last active</TableHeader>
          <TableHeader>{retired ? "Retired" : "Created"}</TableHeader>
          <TableHeader>
            <span className="sr-only">Actions</span>
          </TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {projects.map((p) => {
          const u = usage?.get(p.id);
          return (
            <TableRow key={p.id} href={`/project/${p.id}`} title={p.name}>
              <TableCell className="font-medium">
                <div className="flex items-center gap-2">
                  {p.name}
                  {p.received_after_retired_ms ? (
                    <Badge color="amber">New traces since retiring, {fmtRelative(p.received_after_retired_ms)}</Badge>
                  ) : null}
                </div>
              </TableCell>
              <TableCell className="text-right">{usage ? fmtUsd(u?.cost) : "…"}</TableCell>
              <TableCell className="text-right">{usage ? fmtNum(u?.tokens) : "…"}</TableCell>
              <TableCell className="text-right">{usage ? fmtNum(u?.calls) : "…"}</TableCell>
              <TableCell className="text-right">{fmtNum(p.stats?.traces ?? 0)}</TableCell>
              <TableCell className="text-muted-foreground">{fmtRelative(p.last_activity_ms)}</TableCell>
              <TableCell className="text-muted-foreground">{fmtRelative(retired ? p.retired_at : p.created_at)}</TableCell>
              <TableCell className="text-right">
                <Button plain disabled={pending} aria-label={`${retired ? "Restore" : "Retire"} ${p.name}`} onClick={() => onToggle(p)}>
                  {retired ? "Restore" : "Retire"}
                </Button>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

export function ProjectsPage() {
  const projects = useProjects();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const to = Math.ceil(Date.now() / 60_000) * 60_000;
  const usage = useQuery({
    queryKey: ["overview", "all-projects-30d", to],
    // Retired projects are included because they are listed below with their own numbers.
    queryFn: () => api.overview({ from: to - 30 * DAY, to, bucket: "day", groupBy: "project", includeRetired: true }),
  });
  const retire = useRetire();
  const [showRetired, setShowRetired] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ id: string; keys: NewKeys } | null>(null);
  const creating = params.get("new") === "1";

  const create = useMutation({
    mutationFn: () => api.createProject(name.trim()),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["projects"] });
      setName("");
      setParams({}, { replace: true });
      setCreated({ id: r.project.id, keys: { publicKey: r.publicKey, secretKey: r.secretKey } });
    },
  });

  const perProject = new Map<string, Usage>();
  for (const r of usage.data?.series ?? []) {
    const acc = perProject.get(r.key) ?? { cost: 0, tokens: 0, calls: 0 };
    acc.cost += Number(r.cost);
    acc.tokens += Number(r.total_tokens);
    acc.calls += Number(r.generations);
    perProject.set(r.key, acc);
  }

  const usageByProject = usage.isLoading ? undefined : perProject;
  const all = projects.data?.data ?? [];
  const active = all.filter((p) => !p.retired_at);
  const retired = all.filter((p) => p.retired_at);
  const retiredCost = retired.reduce((s, p) => s + (perProject.get(p.id)?.cost ?? 0), 0);
  const stillReceiving = retired.filter((p) => p.received_after_retired_ms).length;
  // After a change: what happened, with the way back.
  const changed = retire.isSuccess ? retire.variables : null;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Heading>Projects</Heading>
        <Button onClick={() => setParams({ new: "1" })}>
          <Plus />
          New project
        </Button>
      </div>

      {projects.isLoading ? <LoadingState /> : null}
      {projects.error ? <ErrorState error={projects.error} /> : null}
      {projects.data && projects.data.data.length === 0 ? (
        <EmptyState title="No projects yet">Create a project to get API keys and start sending traces.</EmptyState>
      ) : null}

      {retire.error ? <ErrorState error={retire.error} /> : null}
      {changed ? (
        <div role="status" className="mt-6 flex flex-wrap items-center gap-3 rounded-lg border border-border px-3 py-2 text-label">
          <p className="min-w-0 flex-1">
            {changed.retire
              ? `${changed.project.name} is retired. Its traces are kept and its keys still work.`
              : `${changed.project.name} is active again.`}
          </p>
          <Button plain onClick={() => retire.mutate({ project: changed.project, retire: !changed.retire })}>
            Undo
          </Button>
          <Button plain onClick={() => retire.reset()}>
            Dismiss
          </Button>
        </div>
      ) : null}

      {active.length > 0 ? (
        <ProjectsTable
          projects={active}
          usage={usageByProject}
          pending={retire.isPending}
          onToggle={(project) => retire.mutate({ project, retire: true })}
        />
      ) : null}
      {all.length > 0 && active.length === 0 ? (
        <EmptyState title="No active projects">Every project is retired. Restore one below, or create a new one.</EmptyState>
      ) : null}

      {retired.length > 0 ? (
        <section className="mt-8">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button plain aria-expanded={showRetired} aria-controls="retired-projects" onClick={() => setShowRetired((v) => !v)}>
              <ChevronRight className={showRetired ? "rotate-90 transition-transform" : "transition-transform"} />
              Retired ({retired.length})
            </Button>
            {usageByProject && retiredCost > 0 ? <Text>{fmtUsd(retiredCost)} in the last 30 days</Text> : null}
            {stillReceiving > 0 ? <Badge color="amber">{stillReceiving} got new traces since retiring</Badge> : null}
          </div>
          {showRetired ? (
            <div id="retired-projects">
              <ProjectsTable
                retired
                projects={retired}
                usage={usageByProject}
                pending={retire.isPending}
                onToggle={(project) => retire.mutate({ project, retire: false })}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      <Dialog open={creating} onClose={() => setParams({}, { replace: true })}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <DialogTitle>New project</DialogTitle>
          <DialogBody>
            <Field>
              <Label>Project name</Label>
              <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} invalid={create.isError} />
              {create.isError ? <ErrorMessage>{(create.error as Error).message}</ErrorMessage> : null}
            </Field>
          </DialogBody>
          <DialogActions>
            <Button plain onClick={() => setParams({}, { replace: true })}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || create.isPending}>
              {create.isPending ? "Creating…" : "Create"}
            </Button>
          </DialogActions>
        </form>
      </Dialog>

      <NewKeysDialog
        keys={created?.keys ?? null}
        title="Project created"
        onClose={() => {
          const id = created?.id;
          setCreated(null);
          if (id) navigate(`/project/${id}`);
        }}
      />
    </>
  );
}
