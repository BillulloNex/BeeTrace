import { Search } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { Heading } from "../catalyst/heading";
import { Input, InputGroup } from "../catalyst/input";
import { Select } from "../catalyst/select";
import { Switch, SwitchField } from "../catalyst/switch";
import { Label } from "../catalyst/fieldset";
import { Text } from "../catalyst/text";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { useProject, useProjects } from "../components/layout";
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
          <mark key={i} className="rounded-sm bg-warning-subtle px-0.5 text-warning-foreground shadow-[inset_0_0_0_1px_var(--warning-edge)]">
            {p.slice(1, -1)}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </span>
  );
}

const SEARCH_LIMIT = "Search covers recent traces only (about 14 days). Find older ones by time range, name, user or session.";

function SearchResults({ projectId, q, mode }: { projectId: string; q: string; mode: "keyword" | "semantic" }) {
  const results = useQuery({ queryKey: ["search", projectId, q, mode], queryFn: () => api.search({ projectId, q, mode }) });
  if (results.isLoading) return <LoadingState label="Searching…" />;
  if (results.error) return <ErrorState error={results.error} />;
  const rows = results.data?.data ?? [];
  if (results.data?.error) return <ErrorState error={results.data.error} />;
  if (rows.length === 0) return <EmptyState title="No matches">{SEARCH_LIMIT}</EmptyState>;
  return (
    <>
    <Text className="mt-4">{SEARCH_LIMIT}</Text>
    <Table dense className="mt-4">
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
            <TableCell className="whitespace-nowrap text-muted-foreground" title={fmtTime(r.start_ms)}>
              {fmtRelative(r.start_ms)}
            </TableCell>
            <TableCell className="max-w-64">
              <div className="flex min-w-0 items-center gap-2">
                <TypeBadge type={r.type} />
                <span className="truncate font-medium">{r.name}</span>
              </div>
            </TableCell>
            <TableCell className="max-w-xl text-body-sm whitespace-normal text-muted-foreground">
              {mode === "keyword" ? <Snippet text={r.snippet ?? ""} /> : `${Math.round((r.score ?? 0) * 100)}%`}
            </TableCell>
            <TableCell className="text-right">{fmtUsd(r.total_cost)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    </>
  );
}

export function TracesPage() {
  const { projectId } = useProject();
  const range = useRange("7d");
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const projects = useProjects();
  const mode = params.get("mode") === "semantic" ? "semantic" : "keyword";
  // Also shown on an old semantic link, so there is a way back to keyword search.
  const showMode = projects.data?.semanticSearch || mode === "semantic";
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
            <Search />
            <Input
              name="q"
              placeholder={mode === "semantic" ? "Describe what you're looking for…" : "Search inputs, outputs and errors…"}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
          </InputGroup>
        </form>
        {showMode ? <div>
          <Select aria-label="Search mode" value={mode} onChange={(e) => update({ mode: e.target.value === "semantic" ? "semantic" : null })}>
            <option value="keyword">Keyword</option>
            <option value="semantic">Semantic</option>
          </Select>
        </div> : null}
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
          empty={<EmptyState title="No traces in this time range">Try a longer time range.</EmptyState>}
        />
      )}
    </>
  );
}
