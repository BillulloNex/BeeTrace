import { useInfiniteQuery } from "@tanstack/react-query";
import { api, parseJsonSafe, type TraceRow } from "../api";
import { Badge } from "../catalyst/badge";
import { Button } from "../catalyst/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { fmtDuration, fmtNum, fmtRelative, fmtTime, fmtUsd } from "../format";
import { EmptyState, ErrorState, LoadingState } from "./ui";

export interface TraceFilter {
  projectId: string;
  from?: number;
  to?: number;
  userId?: string;
  sessionId?: string;
  errorsOnly?: boolean;
}

function preview(text: string | null): string {
  if (!text) return "";
  const parsed = parseJsonSafe<unknown>(text, text);
  if (typeof parsed === "string") return parsed;
  const parts: string[] = [];
  const walk = (v: unknown, key?: string) => {
    if (parts.join(" ").length > 300) return;
    if (typeof v === "string" && key !== "role" && key !== "type") parts.push(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x));
    else if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => walk(x, k));
  };
  walk(parsed);
  return parts.join(" ");
}

export function TracesTable({ filter, empty }: { filter: TraceFilter; empty?: React.ReactNode }) {
  const q = useInfiniteQuery({
    queryKey: ["traces", filter],
    queryFn: ({ pageParam }) => api.traces({ ...filter, limit: 50, before: pageParam ?? undefined }),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextBefore,
  });
  const rows: TraceRow[] = q.data?.pages.flatMap((p) => p.data) ?? [];

  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} />;
  if (rows.length === 0) return <>{empty ?? <EmptyState title="No traces match" />}</>;

  return (
    <>
      <Table dense className="mt-4">
        <TableHead>
          <TableRow>
            <TableHeader>Time</TableHeader>
            <TableHeader>Name</TableHeader>
            <TableHeader>Input</TableHeader>
            <TableHeader>User</TableHeader>
            <TableHeader className="text-right">Latency</TableHeader>
            <TableHeader className="text-right">Tokens</TableHeader>
            <TableHeader className="text-right">Cost</TableHeader>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((t) => (
            <TableRow key={t.trace_id} href={`/project/${filter.projectId}/traces/${t.trace_id}`} title={t.name ?? t.trace_id}>
              <TableCell className="whitespace-nowrap text-muted-foreground" title={fmtTime(t.start_ms)}>
                {fmtRelative(t.start_ms)}
              </TableCell>
              <TableCell className="max-w-56">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium">{t.name ?? "–"}</span>
                  {t.error_count > 0 ? <Badge color="red">{t.error_count} error{t.error_count > 1 ? "s" : ""}</Badge> : null}
                </div>
              </TableCell>
              <TableCell className="max-w-96 truncate text-muted-foreground">{preview(t.input_preview) || "–"}</TableCell>
              <TableCell className="max-w-48 truncate text-muted-foreground">{t.user_id ?? "–"}</TableCell>
              <TableCell className="text-right whitespace-nowrap">{fmtDuration(t.end_ms - t.start_ms)}</TableCell>
              <TableCell className="text-right">{fmtNum(t.total_tokens)}</TableCell>
              <TableCell className="text-right">{fmtUsd(t.total_cost)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {q.hasNextPage ? (
        <div className="mt-6 flex justify-center">
          <Button outline onClick={() => q.fetchNextPage()} disabled={q.isFetchingNextPage}>
            {q.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        </div>
      ) : null}
    </>
  );
}
