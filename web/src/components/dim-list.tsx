import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { fmtNum, fmtUsd } from "../format";
import { EmptyState, ErrorState, LoadingState } from "./ui";

const dayLabel = (day: number) => new Date(day).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

/** Sessions / users table backed by the daily rollups, so it covers any time range (short ranges are counted exactly). */
export function DimList({
  projectId,
  dim,
  from,
  to,
  title,
  hrefFor,
  emptyHint,
}: {
  projectId: string;
  dim: "session" | "user";
  from: number;
  to: number;
  title: string;
  hrefFor: (value: string) => string;
  emptyHint: string;
}) {
  const q = useQuery({
    queryKey: ["top", projectId, dim, from, to, 200],
    queryFn: () => api.top({ projectId, dim, from, to, limit: 200 }),
  });
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorState error={q.error} />;
  const rows = (q.data?.data ?? []).slice().sort((a, b) => b.last_day - a.last_day || b.cost - a.cost);
  if (rows.length === 0) return <EmptyState title={`No ${title.toLowerCase()} in this time range`}>{emptyHint}</EmptyState>;
  return (
    <Table dense className="mt-4 [--gutter:--spacing(6)] lg:[--gutter:--spacing(10)]">
      <TableHead>
        <TableRow>
          <TableHeader>{dim === "session" ? "Session" : "User"}</TableHeader>
          <TableHeader>Active</TableHeader>
          <TableHeader className="text-right">LLM calls</TableHeader>
          <TableHeader className="text-right">Observations</TableHeader>
          <TableHeader className="text-right">Tokens</TableHeader>
          <TableHeader className="text-right">Cost</TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.value} href={hrefFor(r.value)} title={r.value}>
            <TableCell className="max-w-80 truncate font-medium">{r.value}</TableCell>
            <TableCell className="whitespace-nowrap text-zinc-500">
              {r.first_day === r.last_day ? dayLabel(r.last_day) : `${dayLabel(r.first_day)} – ${dayLabel(r.last_day)}`}
            </TableCell>
            <TableCell className="text-right">{fmtNum(r.generations)}</TableCell>
            <TableCell className="text-right">{fmtNum(r.observations)}</TableCell>
            <TableCell className="text-right">{fmtNum(r.total_tokens)}</TableCell>
            <TableCell className="text-right">{fmtUsd(r.cost)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
