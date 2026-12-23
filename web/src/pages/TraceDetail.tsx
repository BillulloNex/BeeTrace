import { ChevronLeft } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { useMemo } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api, parseJsonSafe, type ObservationLight } from "../api";
import { Badge } from "../catalyst/badge";
import { DescriptionDetails, DescriptionList, DescriptionTerm } from "../catalyst/description-list";
import { Heading, Subheading } from "../catalyst/heading";
import { Link } from "../catalyst/link";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { IOView } from "../components/io";
import { useProject } from "../components/layout";
import { ErrorState, LevelBadge, LoadingState, TypeBadge } from "../components/ui";
import { fmtDuration, fmtNum, fmtTime, fmtUsd } from "../format";

/** The ingester keeps up to 1M characters per input/output field. */
const MAX_IO_HINT = 1_000_000;

interface Node {
  obs: ObservationLight;
  depth: number;
}

/** Depth-first order of the observation tree; orphans (parent not in this trace) become roots. */
function flattenTree(observations: ObservationLight[]): Node[] {
  const ids = new Set(observations.map((o) => o.span_id));
  const children = new Map<string, ObservationLight[]>();
  const roots: ObservationLight[] = [];
  for (const o of observations) {
    if (o.parent_span_id && ids.has(o.parent_span_id)) {
      const list = children.get(o.parent_span_id) ?? [];
      list.push(o);
      children.set(o.parent_span_id, list);
    } else roots.push(o);
  }
  const out: Node[] = [];
  const visit = (o: ObservationLight, depth: number) => {
    out.push({ obs: o, depth });
    for (const c of (children.get(o.span_id) ?? []).sort((a, b) => a.start_ms - b.start_ms)) visit(c, depth + 1);
  };
  for (const r of roots.sort((a, b) => a.start_ms - b.start_ms)) visit(r, 0);
  return out;
}

function ObservationPanel({ projectId, traceId, spanId }: { projectId: string; traceId: string; spanId: string }) {
  const q = useQuery({ queryKey: ["observation", projectId, spanId], queryFn: () => api.observation(projectId, spanId, traceId) });
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} />;
  const o = q.data!;
  const usage = parseJsonSafe<Record<string, number>>(o.usage, {});
  const cost = parseJsonSafe<Record<string, number>>(o.cost, {});
  const params = parseJsonSafe<Record<string, unknown> | null>(o.model_parameters, null);
  const metadata = parseJsonSafe<Record<string, unknown>>(o.metadata, {});
  const usageKeys = Object.keys(usage).filter((k) => k !== "total");

  return (
    <div className="space-y-6">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <TypeBadge type={o.type} />
          <LevelBadge level={o.level} />
          <Subheading className="truncate">{o.name}</Subheading>
        </div>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted-foreground">
          <span>{fmtTime(o.start_ms)}</span>
          <span>Latency {fmtDuration(o.end_ms !== null ? o.end_ms - o.start_ms : null)}</span>
          {o.completion_start_ms ? <span>First token {fmtDuration(o.completion_start_ms - o.start_ms)}</span> : null}
          {o.model ? <span>{o.model}</span> : null}
          {o.total_tokens ? <span>{fmtNum(o.total_tokens)} tokens</span> : null}
          {o.total_cost ? <span>{fmtUsd(o.total_cost)}</span> : null}
        </div>
        {o.status_message ? (
          <div className="mt-3 rounded-lg border border-destructive-edge bg-destructive-subtle px-3 py-2 font-mono text-xs/5 whitespace-pre-wrap text-destructive-foreground">
            {o.status_message}
          </div>
        ) : null}
      </div>

      <IOView label="Input" text={o.input} truncated={o.input_chars >= MAX_IO_HINT} />
      <IOView label="Output" text={o.output} truncated={o.output_chars >= MAX_IO_HINT} />

      {usageKeys.length > 0 ? (
        <div>
          <Subheading level={3}>Usage</Subheading>
          <Table dense className="mt-2">
            <TableHead>
              <TableRow>
                <TableHeader>Type</TableHeader>
                <TableHeader className="text-right">Tokens</TableHeader>
                <TableHeader className="text-right">Cost</TableHeader>
              </TableRow>
            </TableHead>
            <TableBody>
              {usageKeys.map((k) => (
                <TableRow key={k}>
                  <TableCell className="font-mono text-xs">{k}</TableCell>
                  <TableCell className="text-right">{fmtNum(usage[k])}</TableCell>
                  <TableCell className="text-right">{cost[k] !== undefined ? fmtUsd(cost[k]) : "–"}</TableCell>
                </TableRow>
              ))}
              <TableRow>
                <TableCell className="font-medium">Total</TableCell>
                <TableCell className="text-right font-medium">{fmtNum(o.total_tokens)}</TableCell>
                <TableCell className="text-right font-medium">{fmtUsd(o.total_cost)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
          <p className="mt-2 text-caption text-muted-foreground">
            {o.cost_source === "provided" ? "Cost reported by the client." : o.pricing_tier ? `Priced with the ${o.pricing_tier} tier.` : "No price for this model."}
          </p>
        </div>
      ) : null}

      {params ? (
        <div>
          <Subheading level={3}>Model parameters</Subheading>
          <DescriptionList className="mt-2">
            {Object.entries(params).map(([k, v]) => (
              <div key={k} className="contents">
                <DescriptionTerm>{k}</DescriptionTerm>
                <DescriptionDetails className="font-mono text-xs">{typeof v === "string" ? v : JSON.stringify(v)}</DescriptionDetails>
              </div>
            ))}
          </DescriptionList>
        </div>
      ) : null}

      {Object.keys(metadata).length > 0 ? (
        <details className="group">
          <summary className="cursor-pointer text-subheading text-foreground">
            Metadata ({Object.keys(metadata).length})
          </summary>
          <DescriptionList className="mt-2">
            {Object.entries(metadata)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => (
                <div key={k} className="contents">
                  <DescriptionTerm className="font-mono text-xs break-all">{k}</DescriptionTerm>
                  <DescriptionDetails className="font-mono text-xs break-all">
                    {typeof v === "string" ? v : JSON.stringify(v)}
                  </DescriptionDetails>
                </div>
              ))}
          </DescriptionList>
        </details>
      ) : null}
    </div>
  );
}

export function TraceDetailPage() {
  const { projectId } = useProject();
  const { traceId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const q = useQuery({ queryKey: ["trace", projectId, traceId], queryFn: () => api.trace(projectId, traceId) });
  const nodes = useMemo(() => flattenTree(q.data?.observations ?? []), [q.data]);

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} />;
  const trace = q.data!.trace;
  const start = nodes.length > 0 ? Math.min(...nodes.map((n) => n.obs.start_ms)) : (trace?.start_ms ?? 0);
  const end = nodes.length > 0 ? Math.max(...nodes.map((n) => n.obs.end_ms ?? n.obs.start_ms)) : (trace?.end_ms ?? start);
  const span = Math.max(end - start, 1);
  const selected = params.get("observation") ?? (nodes.some((n) => n.obs.span_id === trace?.root_span_id) ? trace?.root_span_id : null) ?? nodes[0]?.obs.span_id ?? null;
  const tags = parseJsonSafe<string[]>(trace?.tags ?? null, []);

  return (
    <>
      <Link
        href={`/project/${projectId}/traces`}
        className="inline-flex items-center gap-1 text-label text-muted-foreground transition-colors hover:text-foreground"
      >
        <ChevronLeft className="size-4 text-muted-icon" />
        Traces
      </Link>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Heading>{trace?.name ?? "Trace"}</Heading>
        {trace && trace.error_count > 0 ? (
          <Badge color="red">
            {trace.error_count} error{trace.error_count === 1 ? "" : "s"}
          </Badge>
        ) : null}
        {tags.map((t) => (
          <Badge key={t}>{t}</Badge>
        ))}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-body-sm text-muted-foreground">
        <span>{fmtTime(start)}</span>
        <span>Latency {fmtDuration(end - start)}</span>
        {trace ? <span>{fmtNum(trace.total_tokens)} tokens</span> : null}
        {trace ? <span>{fmtUsd(trace.total_cost)}</span> : null}
        {trace?.user_id ? (
          <Link className="underline decoration-border-strong underline-offset-2 hover:text-foreground" href={`/project/${projectId}/users/${encodeURIComponent(trace.user_id)}`}>
            User {trace.user_id}
          </Link>
        ) : null}
        {trace?.session_id ? (
          <Link className="underline decoration-border-strong underline-offset-2 hover:text-foreground" href={`/project/${projectId}/sessions/${encodeURIComponent(trace.session_id)}`}>
            Session {trace.session_id}
          </Link>
        ) : null}
        <span className="font-mono text-caption/5 text-subtle-foreground">{traceId}</span>
      </div>

      {q.data!.fileError ? <ErrorState error={`${q.data!.fileError}. Its totals above are still right.`} /> : null}

      <div className="mt-6 grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div className="self-start overflow-hidden rounded-xl bg-card p-1 shadow-raised lg:max-h-[calc(100vh-14rem)] lg:overflow-y-auto">
          {nodes.map(({ obs, depth }) => {
            const left = ((obs.start_ms - start) / span) * 100;
            const width = Math.max((((obs.end_ms ?? obs.start_ms) - obs.start_ms) / span) * 100, 0.5);
            return (
              <button
                key={obs.span_id}
                type="button"
                onClick={() =>
                  setParams(
                    (prev) => {
                      const next = new URLSearchParams(prev);
                      next.set("observation", obs.span_id);
                      return next;
                    },
                    { replace: true },
                  )
                }
                className={clsx(
                  "block w-full cursor-pointer rounded-lg px-3 py-2 text-left transition-colors duration-150",
                  selected === obs.span_id ? "bg-fill" : "hover:bg-fill-subtle",
                )}
              >
                <div className="flex items-center gap-2" style={{ paddingLeft: depth * 14 }}>
                  <TypeBadge type={obs.type} />
                  <span className="min-w-0 flex-1 truncate text-label text-foreground">{obs.name}</span>
                  {obs.level === "ERROR" ? <span className="size-2 shrink-0 rounded-full bg-destructive-indicator" aria-label="error" /> : null}
                  <span className="shrink-0 font-mono text-caption text-subtle-foreground tabular-nums">
                    {fmtDuration(obs.end_ms !== null ? obs.end_ms - obs.start_ms : null)}
                    {obs.total_cost ? ` · ${fmtUsd(obs.total_cost)}` : ""}
                  </span>
                </div>
                <div className="mt-1.5 h-1 rounded-full bg-fill" style={{ marginLeft: depth * 14 }}>
                  <div
                    className={clsx("h-1 rounded-full", obs.level === "ERROR" ? "bg-destructive-indicator" : obs.type === "GENERATION" ? "bg-(--span-model)" : "bg-muted-foreground")}
                    style={{ marginLeft: `${left}%`, width: `${width}%` }}
                  />
                </div>
              </button>
            );
          })}
        </div>
        <div className="min-w-0">{selected ? <ObservationPanel projectId={projectId} traceId={traceId} spanId={selected} /> : null}</div>
      </div>
    </>
  );
}
