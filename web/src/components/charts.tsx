import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from "recharts";
import type { NameType, ValueType } from "recharts/types/component/DefaultTooltipContent";
import type { RollupRow } from "../api";
import { OTHER_COLOR, SERIES, fmtDay, fmtNum, fmtUsd } from "../format";
import { bucketsBetween, type Bucket } from "../range";

export interface SeriesDef {
  key: string;
  label: string;
  color: string;
}

export interface Stacked {
  rows: Record<string, number>[];
  series: SeriesDef[];
}

const MAX_SERIES = SERIES.length;

/**
 * Pivots rollup rows (bucket x key) into chart rows, keeping the largest keys as their own
 * series (colored in fixed slot order by total, so a key keeps its color) and folding the rest
 * into "Other".
 */
export function pivotByKey(
  series: RollupRow[],
  metric: (r: RollupRow) => number,
  labelOf: (key: string) => string,
  buckets: number[],
): Stacked {
  const totals = new Map<string, number>();
  for (const r of series) totals.set(r.key, (totals.get(r.key) ?? 0) + metric(r));
  const ranked = [...totals.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const keep = ranked.slice(0, ranked.length > MAX_SERIES ? MAX_SERIES - 1 : MAX_SERIES).map(([k]) => k);
  const hasOther = ranked.length > keep.length;
  const defs: SeriesDef[] = keep
    .map((k, i) => ({ key: `s${i}`, label: labelOf(k), color: SERIES[i]! }))
    .concat(hasOther ? [{ key: "other", label: "Other", color: OTHER_COLOR }] : []);
  const slot = new Map(keep.map((k, i) => [k, `s${i}`]));
  const byBucket = new Map<number, Record<string, number>>(buckets.map((b) => [b, { bucket: b }]));
  for (const r of series) {
    const row = byBucket.get(Number(r.bucket)) ?? { bucket: Number(r.bucket) };
    const s = slot.get(r.key) ?? (hasOther ? "other" : null);
    if (s) row[s] = (row[s] ?? 0) + metric(r);
    byBucket.set(Number(r.bucket), row);
  }
  return { rows: [...byBucket.values()].sort((a, b) => a.bucket! - b.bucket!), series: defs };
}

export { bucketsBetween };

function ChartTooltip({
  active,
  payload,
  label,
  series,
  format,
  bucket,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ dataKey?: unknown; value?: unknown }>;
  label?: unknown;
  series: SeriesDef[];
  format: (v: number) => string;
  bucket: Bucket;
}) {
  if (!active || !payload?.length) return null;
  const values = new Map(payload.map((p) => [String(p.dataKey), Number(p.value ?? 0)]));
  const total = [...values.values()].reduce((a, b) => a + b, 0);
  return (
    <div className="min-w-48 rounded-lg bg-white p-3 text-xs/5 shadow-lg ring-1 ring-zinc-950/10 dark:bg-zinc-800 dark:ring-white/10">
      <div className="mb-1 font-medium text-zinc-950 dark:text-white">{fmtDay(Number(label), bucket, true)}</div>
      {[...series].reverse().map((s) =>
        values.get(s.key) ? (
          <div key={s.key} className="flex items-center justify-between gap-4">
            <span className="flex min-w-0 items-center gap-2 text-zinc-600 dark:text-zinc-300">
              <span className="size-2 shrink-0 rounded-xs" style={{ background: s.color }} />
              <span className="truncate">{s.label}</span>
            </span>
            <span className="font-medium text-zinc-950 tabular-nums dark:text-white">{format(values.get(s.key)!)}</span>
          </div>
        ) : null,
      )}
      {series.length > 1 ? (
        <div className="mt-1 flex justify-between border-t border-zinc-950/5 pt-1 font-medium text-zinc-950 dark:border-white/10 dark:text-white">
          <span>Total</span>
          <span className="tabular-nums">{format(total)}</span>
        </div>
      ) : null}
    </div>
  );
}

export function StackedBars({
  data,
  bucket,
  format,
  height = 260,
}: {
  data: Stacked;
  bucket: Bucket;
  format: (v: number) => string;
  height?: number;
}) {
  return (
    <div className="w-full">
      {data.series.length > 1 ? (
        <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs/5 text-zinc-600 dark:text-zinc-400">
          {data.series.map((s) => (
            <li key={s.key} className="flex items-center gap-1.5">
              <span className="size-2 rounded-xs" style={{ background: s.color }} />
              {s.label}
            </li>
          ))}
        </ul>
      ) : null}
      <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data.rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="20%">
          <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
          <XAxis
            dataKey="bucket"
            tickFormatter={(v) => fmtDay(Number(v), bucket)}
            tick={{ fill: "var(--chart-axis)", fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            minTickGap={24}
          />
          <YAxis
            tickFormatter={(v) => format(Number(v))}
            tick={{ fill: "var(--chart-axis)", fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            width={56}
          />
          <Tooltip
            cursor={{ fill: "var(--chart-grid)", opacity: 0.5 }}
            content={(props: TooltipContentProps<ValueType, NameType>) => (
              <ChartTooltip
                active={props.active}
                payload={props.payload as ReadonlyArray<{ dataKey?: unknown; value?: unknown }>}
                label={props.label}
                series={data.series}
                format={format}
                bucket={bucket}
              />
            )}
          />
          {data.series.map((s, i) => (
            <Bar
              key={s.key}
              dataKey={s.key}
              name={s.label}
              stackId="a"
              fill={s.color}
              stroke="var(--chart-surface, transparent)"
              radius={i === data.series.length - 1 ? [4, 4, 0, 0] : 0}
              maxBarSize={36}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
      </div>
    </div>
  );
}

export const usd = (v: number) => fmtUsd(v);
export const tokens = (v: number) => fmtNum(v);
