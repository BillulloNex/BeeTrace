/**
 * Traces per trace name (the dashboard's "Traces" card, like Langfuse's home page). Kept free of
 * Workers imports so the SQL can be tested against plain SQLite.
 */

export const UNNAMED = "(unnamed)";

export interface TraceNameCount {
  name: string;
  count: number;
}

/** Runs one statement and returns its rows. */
export type RunSql = (query: string, ...args: (string | number)[]) => Record<string, unknown>[];

/**
 * Counts traces that started in [from, to), and the `limit` most common names. Both queries are
 * range scans on traces_start. Traces with no name (or an empty one) count as "(unnamed)".
 */
export function countTraceNames(run: RunSql, q: { from: number; to: number; limit: number }): { total: number; data: TraceNameCount[] } {
  const total = Number(run(`SELECT COUNT(*) AS n FROM traces WHERE start_ms >= ? AND start_ms < ?`, q.from, q.to)[0]?.n ?? 0);
  if (total === 0) return { total, data: [] };
  const data = run(
    `SELECT COALESCE(NULLIF(name, ''), '${UNNAMED}') AS name, COUNT(*) AS count
     FROM traces WHERE start_ms >= ? AND start_ms < ?
     GROUP BY 1 ORDER BY count DESC, name LIMIT ?`,
    q.from,
    q.to,
    Math.min(Math.max(q.limit, 1), 500),
  ).map((r) => ({ name: String(r.name), count: Number(r.count) }));
  return { total, data };
}

/** Adds up per-project results: totals sum, names merge, highest count first (ties by name). */
export function mergeTraceNames(parts: { total: number; data: TraceNameCount[] }[], limit: number): { total: number; data: TraceNameCount[] } {
  const counts = new Map<string, number>();
  let total = 0;
  for (const p of parts) {
    total += p.total;
    for (const d of p.data) counts.set(d.name, (counts.get(d.name) ?? 0) + d.count);
  }
  const data = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit);
  return { total, data };
}
