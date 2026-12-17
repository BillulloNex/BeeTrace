import type { TraceNameCounts } from "../api";
import { Subheading } from "../catalyst/heading";
import { Text } from "../catalyst/text";
import { SERIES, fmtNum } from "../format";
import { EmptyState, ErrorState, LoadingState } from "./ui";

const DAY = 86_400_000;

/** Traces in the range and how many per trace name, like the Traces card on Langfuse's home page. */
export function TraceNamesCard({ from, data, isLoading, error }: { from: number; data?: TraceNameCounts; isLoading: boolean; error: unknown }) {
  const max = Math.max(1, ...(data?.data ?? []).map((d) => d.count));
  // Trace rows expire with the hot window; say so when the range reaches back further than that.
  const truncated = data && from < data.keptFromMs - 60_000;
  const keptDays = data ? Math.round((data.to - data.keptFromMs) / DAY) : 0;
  return (
    <section className="rounded-xl bg-card p-4 shadow-raised">
      <Subheading>Traces</Subheading>
      {error ? <ErrorState error={error} /> : null}
      {isLoading ? <LoadingState /> : null}
      {data && data.total === 0 ? (
        <EmptyState title="No traces in this time range">
          {truncated ? `Traces are kept for ${keptDays} days; usage totals are kept forever.` : null}
        </EmptyState>
      ) : null}
      {data && data.total > 0 ? (
        <>
          <div className="mt-3 text-stat tabular-nums text-foreground">{fmtNum(data.total)}</div>
          <Text>Total traces tracked</Text>
          <ul className="mt-4 max-w-3xl space-y-1">
            {data.data.map((d) => (
              <li key={d.name} className="flex items-center gap-3" title={`${d.name}: ${d.count.toLocaleString()}`}>
                <span className="w-12 shrink-0 text-right font-mono text-body-sm tabular-nums text-muted-foreground">{fmtNum(d.count)}</span>
                <div className="relative min-w-0 flex-1">
                  <div
                    aria-hidden
                    className="absolute inset-y-0 left-0 rounded-md opacity-25"
                    style={{ width: `${Math.max(1, (d.count / max) * 100)}%`, backgroundColor: SERIES[0] }}
                  />
                  <div className="relative truncate px-2 text-body-sm leading-7 text-foreground">{d.name}</div>
                </div>
              </li>
            ))}
          </ul>
          {data.data.reduce((s, d) => s + d.count, 0) < data.total ? (
            <Text className="mt-3">Top {data.data.length} names shown.</Text>
          ) : null}
          {truncated ? <Text className="mt-3">Counts cover the past {keptDays} days; older traces are not kept.</Text> : null}
        </>
      ) : null}
    </section>
  );
}
