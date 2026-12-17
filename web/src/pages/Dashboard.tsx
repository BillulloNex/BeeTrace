import { useQuery } from "@tanstack/react-query";
import { api, type RollupRow } from "../api";
import { Heading, Subheading } from "../catalyst/heading";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../catalyst/table";
import { Text } from "../catalyst/text";
import { StackedBars, bucketsBetween, pivotByKey, tokens, usd } from "../components/charts";
import { useProject } from "../components/layout";
import { RangePicker, useRange } from "../components/time-range";
import { TraceNamesCard } from "../components/trace-names-card";
import { EmptyState, ErrorState, LoadingState, Stat, TypeBadge } from "../components/ui";
import { SERIES, fmtNum, fmtUsd } from "../format";

const TOKEN_SERIES = [
  { field: "input_tokens", label: "Input" },
  { field: "output_tokens", label: "Output" },
  { field: "cache_read_tokens", label: "Cache read" },
  { field: "cache_write_tokens", label: "Cache write" },
  { field: "reasoning_tokens", label: "Reasoning" },
] as const;

function sumBy(rows: RollupRow[], key: (r: RollupRow) => string) {
  const out = new Map<string, RollupRow>();
  for (const r of rows) {
    const k = key(r);
    const acc = out.get(k) ?? ({ ...r, key: k } as RollupRow);
    if (out.has(k)) {
      for (const f of [
        "observations",
        "errors",
        "generations",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_write_tokens",
        "reasoning_tokens",
        "other_tokens",
        "total_tokens",
        "cost",
      ] as const) {
        acc[f] = Number(acc[f]) + Number(r[f]);
      }
    }
    out.set(k, acc);
  }
  return [...out.values()];
}

export function DashboardPage() {
  const { projectId, project } = useProject();
  const range = useRange("7d");
  const byModel = useQuery({
    queryKey: ["overview", projectId, "model", range.from, range.to, range.bucket],
    queryFn: () => api.overview({ projectId, from: range.from, to: range.to, bucket: range.bucket, groupBy: "model" }),
  });
  const users = useQuery({
    queryKey: ["top", projectId, "user", range.from, range.to],
    queryFn: () => api.top({ projectId, from: range.from, to: range.to, dim: "user", limit: 10 }),
  });
  const names = useQuery({
    queryKey: ["top", projectId, "name", range.from, range.to],
    queryFn: () => api.top({ projectId, from: range.from, to: range.to, dim: "name", limit: 10 }),
  });

  const traceNames = useQuery({
    queryKey: ["trace-names", projectId, range.from, range.to],
    queryFn: () => api.traceNames({ projectId, from: range.from, to: range.to, limit: 10 }),
  });

  const series = byModel.data?.series ?? [];
  const totals = byModel.data?.totals;
  // The server may answer sub-hour requests by the hour (minute detail only exists for the last HOT_DAYS).
  const bucket = byModel.data?.bucket ?? range.bucket;
  const coarser = byModel.data && byModel.data.bucket !== range.bucket;
  const buckets = bucketsBetween(range.from, range.to, bucket);
  const costChart = pivotByKey(series, (r) => Number(r.cost), (k) => k || "No model", buckets);
  const tokenRows = sumBy(series, (r) => String(r.bucket));
  const tokenChart = {
    series: TOKEN_SERIES.map((t, i) => ({ key: t.field, label: t.label, color: SERIES[i]! })).filter((s) =>
      tokenRows.some((r) => Number(r[s.key as keyof RollupRow]) > 0),
    ),
    rows: buckets.map((b) => {
      const r = tokenRows.find((x) => Number(x.bucket) === b);
      const row: Record<string, number> = { bucket: b };
      for (const t of TOKEN_SERIES) row[t.field] = Number(r?.[t.field] ?? 0);
      return row;
    }),
  };
  const models = sumBy(series, (r) => r.key)
    .filter((m) => m.key && (Number(m.generations) > 0 || Number(m.cost) > 0))
    .sort((a, b) => Number(b.cost) - Number(a.cost));

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Heading>{project?.name ?? "Dashboard"}</Heading>
        <div className="min-w-0 max-w-full">
          <RangePicker range={range} />
        </div>
      </div>

      {byModel.error ? <ErrorState error={byModel.error} /> : null}

      <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat title="Total cost" value={totals ? fmtUsd(totals.cost) : "…"} />
        <Stat title="Total tokens" value={totals ? fmtNum(totals.total_tokens) : "…"} />
        <Stat title="LLM calls" value={totals ? fmtNum(totals.generations) : "…"} />
        <Stat
          title="Observations"
          value={totals ? fmtNum(totals.observations) : "…"}
          detail={totals && totals.errors > 0 ? `${fmtNum(totals.errors)} errors` : undefined}
        />
      </div>

      {byModel.isLoading ? <LoadingState /> : null}
      {byModel.data && totals?.observations === 0 ? (
        <EmptyState title="No data in this time range">
          Send traces with this project's keys (see Settings), or pick a longer range.
        </EmptyState>
      ) : null}

      {byModel.data && totals && totals.observations > 0 ? (
        <>
          <div className="mt-8">
            <TraceNamesCard from={range.from} data={traceNames.data} isLoading={traceNames.isLoading} error={traceNames.error} />
          </div>

          {coarser ? (
            <Text className="mt-8">
              Per-minute detail only exists while spans are kept (14 days by default), so this range is charted and counted by whole hours.
            </Text>
          ) : null}
          <div className={coarser ? "mt-4 grid gap-4 xl:grid-cols-2" : "mt-8 grid gap-4 xl:grid-cols-2"}>
            <section className="rounded-xl bg-card p-4 shadow-raised">
              <Subheading>Cost by model</Subheading>
              <div className="mt-3">
                <StackedBars data={costChart} bucket={bucket} format={usd} />
              </div>
            </section>
            <section className="rounded-xl bg-card p-4 shadow-raised">
              <Subheading>Tokens by type</Subheading>
              <div className="mt-3">
                <StackedBars data={tokenChart} bucket={bucket} format={tokens} />
              </div>
            </section>
          </div>

          <Subheading className="mt-8">Model usage</Subheading>
          <Table dense className="mt-4">
            <TableHead>
              <TableRow>
                <TableHeader>Model</TableHeader>
                <TableHeader className="text-right">Calls</TableHeader>
                <TableHeader className="text-right">Input</TableHeader>
                <TableHeader className="text-right">Output</TableHeader>
                <TableHeader className="text-right">Cache read</TableHeader>
                <TableHeader className="text-right">Cache write</TableHeader>
                <TableHeader className="text-right">Cost</TableHeader>
              </TableRow>
            </TableHead>
            <TableBody>
              {models.map((m) => (
                <TableRow key={m.key}>
                  <TableCell className="font-medium">{m.key}</TableCell>
                  <TableCell className="text-right">{fmtNum(m.generations)}</TableCell>
                  <TableCell className="text-right">{fmtNum(m.input_tokens)}</TableCell>
                  <TableCell className="text-right">{fmtNum(m.output_tokens)}</TableCell>
                  <TableCell className="text-right">{fmtNum(m.cache_read_tokens)}</TableCell>
                  <TableCell className="text-right">{fmtNum(m.cache_write_tokens)}</TableCell>
                  <TableCell className="text-right font-medium">{fmtUsd(m.cost)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          <div className="mt-8 grid gap-4 xl:grid-cols-2">
            <section>
              <Subheading>Top users</Subheading>
              {users.data && users.data.data.length === 0 ? <Text className="mt-4">No user ids reported.</Text> : null}
              <Table dense className={users.data && users.data.data.length === 0 ? "hidden" : "mt-4"}>
                <TableHead>
                  <TableRow>
                    <TableHeader>User</TableHeader>
                    <TableHeader className="text-right">Calls</TableHeader>
                    <TableHeader className="text-right">Tokens</TableHeader>
                    <TableHeader className="text-right">Cost</TableHeader>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {(users.data?.data ?? []).map((u) => (
                    <TableRow key={u.value} href={`/project/${projectId}/users/${encodeURIComponent(u.value)}`}>
                      <TableCell className="max-w-64 truncate">{u.value}</TableCell>
                      <TableCell className="text-right">{fmtNum(u.generations)}</TableCell>
                      <TableCell className="text-right">{fmtNum(u.total_tokens)}</TableCell>
                      <TableCell className="text-right">{fmtUsd(u.cost)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </section>
            <section>
              <Subheading>Top tools and calls</Subheading>
              <Table dense className="mt-4">
                <TableHead>
                  <TableRow>
                    <TableHeader>Name</TableHeader>
                    <TableHeader className="text-right">Count</TableHeader>
                    <TableHeader className="text-right">Errors</TableHeader>
                    <TableHeader className="text-right">Cost</TableHeader>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {(names.data?.data ?? [])
                    .slice()
                    .sort((a, b) => b.observations - a.observations)
                    .map((n) => {
                      const idx = n.value.indexOf(":");
                      const type = n.value.slice(0, idx);
                      const name = n.value.slice(idx + 1);
                      return (
                        <TableRow key={n.value}>
                          <TableCell className="max-w-72">
                            <div className="flex min-w-0 items-center gap-2">
                              <TypeBadge type={type} />
                              <span className="truncate">{name}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">{fmtNum(n.observations)}</TableCell>
                          <TableCell className="text-right">{n.errors ? fmtNum(n.errors) : "–"}</TableCell>
                          <TableCell className="text-right">{fmtUsd(n.cost)}</TableCell>
                        </TableRow>
                      );
                    })}
                </TableBody>
              </Table>
            </section>
          </div>
        </>
      ) : null}
    </>
  );
}
