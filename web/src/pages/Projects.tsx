import { PlusIcon } from "@heroicons/react/16/solid";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, type NewKeys } from "../api";
import { Button } from "../catalyst/button";
import { Dialog, DialogActions, DialogBody, DialogTitle } from "../catalyst/dialog";
import { ErrorMessage, Field, Label } from "../catalyst/fieldset";
import { Heading } from "../catalyst/heading";
import { Input } from "../catalyst/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { NewKeysDialog } from "../components/keys";
import { useProjects } from "../components/layout";
import { EmptyState, ErrorState, LoadingState } from "../components/ui";
import { fmtNum, fmtRelative, fmtUsd } from "../format";

const DAY = 86_400_000;

export function ProjectsPage() {
  const projects = useProjects();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const to = Math.ceil(Date.now() / 60_000) * 60_000;
  const usage = useQuery({
    queryKey: ["overview", "all-projects-30d", to],
    queryFn: () => api.overview({ from: to - 30 * DAY, to, bucket: "day", groupBy: "project" }),
  });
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

  const perProject = new Map<string, { cost: number; tokens: number; calls: number }>();
  for (const r of usage.data?.series ?? []) {
    const acc = perProject.get(r.key) ?? { cost: 0, tokens: 0, calls: 0 };
    acc.cost += Number(r.cost);
    acc.tokens += Number(r.total_tokens);
    acc.calls += Number(r.generations);
    perProject.set(r.key, acc);
  }

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <Heading>Projects</Heading>
        <Button onClick={() => setParams({ new: "1" })}>
          <PlusIcon />
          New project
        </Button>
      </div>

      {projects.isLoading ? <LoadingState /> : null}
      {projects.error ? <ErrorState error={projects.error} /> : null}
      {projects.data && projects.data.data.length === 0 ? (
        <EmptyState title="No projects yet">Create a project to get API keys and start sending traces.</EmptyState>
      ) : null}

      {projects.data && projects.data.data.length > 0 ? (
        <Table className="mt-8 [--gutter:--spacing(6)] lg:[--gutter:--spacing(10)]">
          <TableHead>
            <TableRow>
              <TableHeader>Name</TableHeader>
              <TableHeader className="text-right">Cost (30d)</TableHeader>
              <TableHeader className="text-right">Tokens (30d)</TableHeader>
              <TableHeader className="text-right">LLM calls (30d)</TableHeader>
              <TableHeader className="text-right">Recent traces</TableHeader>
              <TableHeader>Last active</TableHeader>
              <TableHeader>Created</TableHeader>
            </TableRow>
          </TableHead>
          <TableBody>
            {projects.data.data.map((p) => {
              const u = perProject.get(p.id);
              return (
                <TableRow key={p.id} href={`/project/${p.id}`} title={p.name}>
                  <TableCell className="font-medium">{p.name}</TableCell>
                  <TableCell className="text-right">{usage.isLoading ? "…" : fmtUsd(u?.cost)}</TableCell>
                  <TableCell className="text-right">{usage.isLoading ? "…" : fmtNum(u?.tokens)}</TableCell>
                  <TableCell className="text-right">{usage.isLoading ? "…" : fmtNum(u?.calls)}</TableCell>
                  <TableCell className="text-right">{fmtNum(p.stats?.traces ?? 0)}</TableCell>
                  <TableCell className="text-zinc-500">{fmtRelative(p.last_activity_ms)}</TableCell>
                  <TableCell className="text-zinc-500">{fmtRelative(p.created_at)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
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
