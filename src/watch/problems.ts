/**
 * Problem detection: turns a project's recent signals into a short list of things worth fixing,
 * so an AI agent (or a person) can catch them while they are small.
 *
 * Everything compares a recent window (default: the last 24 hours) with a baseline (default: the
 * 7 days before it), normalised per hour, so a quiet project and a busy one are judged the same way.
 * A problem is either already happening (errors, especially new ones) or a trend that leads to one
 * (error rate, latency, cost or tokens per trace creeping up, answers coming back empty, traffic
 * stopping, models with no price).
 */

export type Severity = "high" | "medium" | "low";

export type ProblemKind =
  | "new_error"
  | "rising_error"
  | "ongoing_error"
  | "new_warning"
  | "rising_warning"
  | "error_rate"
  | "empty_outputs"
  | "slower"
  | "costlier"
  | "heavier"
  | "went_quiet"
  | "unpriced_model"
  | "lost_upload";

export interface Problem {
  kind: ProblemKind;
  severity: Severity;
  /** One line: what is wrong. */
  title: string;
  /** The numbers behind it. */
  detail: string;
  /** Trace or observation name it concerns (null for project-wide problems). */
  name: string | null;
  /** A trace that shows it, when there is one. */
  sampleTraceId: string | null;
  firstSeenMs: number | null;
  lastSeenMs: number | null;
  /** Count in the window (errors, empty answers, slow traces, ...). */
  count: number;
}

/** Errors and warnings grouped by level, observation name and (truncated) status message. */
export interface IssueGroup {
  level: "ERROR" | "WARNING";
  name: string;
  message: string;
  windowCount: number;
  baselineCount: number;
  firstSeenMs: number;
  lastSeenMs: number;
  sampleTraceId: string | null;
}

/** Per trace name: how traces behaved in the window and in the baseline. */
export interface TraceGroup {
  name: string;
  window: TraceStats;
  baseline: TraceStats;
  sampleSlowTraceId: string | null;
  sampleEmptyTraceId: string | null;
  sampleErrorTraceId: string | null;
  lastSeenMs: number | null;
}

export interface TraceStats {
  traces: number;
  withErrors: number;
  /** Finished traces with no output at all. */
  emptyOutputs: number;
  p95DurationMs: number;
  avgCost: number;
  avgTokens: number;
}

export interface Signals {
  windowFrom: number;
  windowTo: number;
  baselineFrom: number;
  issues: IssueGroup[];
  traces: TraceGroup[];
  unpricedModels: { model: string; generations: number; lastHourMs: number }[];
}

export interface Thresholds {
  /** A trend must be at least this many times the baseline (per hour or per trace). */
  ratio: number;
  /** Fewest traces in both window and baseline before comparing averages. */
  minTraces: number;
  /** Fewest events in the window before calling an error or empty answers "rising". */
  minEvents: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { ratio: 1.5, minTraces: 5, minEvents: 3 };

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

const pct = (x: number) => `${Math.round(x * 100)}%`;
const secs = (ms: number) => (ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 1000).toFixed(1)} s`);
const usd = (x: number) => (x >= 0.01 ? `$${x.toFixed(2)}` : `$${x.toPrecision(2)}`);
const num = (x: number) => (x >= 1000 ? `${Math.round(x).toLocaleString("en-US")}` : `${Math.round(x)}`);
const times = (a: number, b: number) => `${(a / b).toFixed(1)}x`;

export function findProblems(s: Signals, t: Thresholds = DEFAULT_THRESHOLDS): Problem[] {
  const windowHours = Math.max((s.windowTo - s.windowFrom) / 3_600_000, 1 / 60);
  const baselineHours = Math.max((s.windowFrom - s.baselineFrom) / 3_600_000, 1 / 60);
  const problems: Problem[] = [];

  for (const g of s.issues) {
    if (g.windowCount <= 0) continue;
    const isError = g.level === "ERROR";
    const what = g.message ? `${g.name}: ${g.message}` : g.name;
    const base = {
      name: g.name,
      sampleTraceId: g.sampleTraceId,
      firstSeenMs: g.firstSeenMs,
      lastSeenMs: g.lastSeenMs,
      count: g.windowCount,
    };
    const rateNow = g.windowCount / windowHours;
    const rateBefore = g.baselineCount / baselineHours;
    if (g.baselineCount === 0) {
      problems.push({
        ...base,
        kind: isError ? "new_error" : "new_warning",
        severity: isError ? "high" : "medium",
        title: `New ${isError ? "error" : "warning"}: ${what}`,
        detail: `${g.windowCount} in the window, none in the baseline.`,
      });
    } else if (g.windowCount >= t.minEvents && rateNow >= t.ratio * rateBefore) {
      problems.push({
        ...base,
        kind: isError ? "rising_error" : "rising_warning",
        severity: isError ? "high" : "medium",
        title: `${isError ? "Error" : "Warning"} happening more often: ${what}`,
        detail: `${rateNow.toFixed(2)}/h now vs ${rateBefore.toFixed(2)}/h before (${times(rateNow, rateBefore)}); ${g.windowCount} in the window.`,
      });
    } else if (isError) {
      problems.push({
        ...base,
        kind: "ongoing_error",
        severity: "low",
        title: `Ongoing error: ${what}`,
        detail: `${g.windowCount} in the window, ${g.baselineCount} in the baseline (about the usual rate).`,
      });
    }
  }

  for (const g of s.traces) {
    const w = g.window;
    const b = g.baseline;
    const comparable = w.traces >= t.minTraces && b.traces >= t.minTraces;

    const errNow = w.traces ? w.withErrors / w.traces : 0;
    const errBefore = b.traces ? b.withErrors / b.traces : 0;
    if (comparable && w.withErrors >= t.minEvents && errNow >= 0.05 && errNow >= Math.max(t.ratio * errBefore, errBefore + 0.05)) {
      problems.push({
        kind: "error_rate",
        severity: errNow >= 0.25 ? "high" : "medium",
        title: `More "${g.name}" traces failing`,
        detail: `${pct(errNow)} of traces had an error (${w.withErrors} of ${w.traces}) vs ${pct(errBefore)} before.`,
        name: g.name,
        sampleTraceId: g.sampleErrorTraceId,
        firstSeenMs: null,
        lastSeenMs: g.lastSeenMs,
        count: w.withErrors,
      });
    }

    const emptyNow = w.traces ? w.emptyOutputs / w.traces : 0;
    const emptyBefore = b.traces ? b.emptyOutputs / b.traces : 0;
    // Only for trace names that normally do produce output (some never set one).
    if (comparable && emptyBefore < 0.5 && w.emptyOutputs >= t.minEvents && emptyNow >= Math.max(t.ratio * emptyBefore, emptyBefore + 0.1)) {
      problems.push({
        kind: "empty_outputs",
        severity: emptyNow >= 0.25 ? "high" : "medium",
        title: `"${g.name}" traces ending with no output`,
        detail: `${pct(emptyNow)} came back empty (${w.emptyOutputs} of ${w.traces}) vs ${pct(emptyBefore)} before.`,
        name: g.name,
        sampleTraceId: g.sampleEmptyTraceId,
        firstSeenMs: null,
        lastSeenMs: g.lastSeenMs,
        count: w.emptyOutputs,
      });
    }

    if (comparable && b.p95DurationMs > 0 && w.p95DurationMs >= t.ratio * b.p95DurationMs && w.p95DurationMs - b.p95DurationMs >= 1000) {
      problems.push({
        kind: "slower",
        severity: w.p95DurationMs >= 2 * b.p95DurationMs ? "medium" : "low",
        title: `"${g.name}" getting slower`,
        detail: `p95 duration ${secs(w.p95DurationMs)} vs ${secs(b.p95DurationMs)} before (${times(w.p95DurationMs, b.p95DurationMs)}).`,
        name: g.name,
        sampleTraceId: g.sampleSlowTraceId,
        firstSeenMs: null,
        lastSeenMs: g.lastSeenMs,
        count: w.traces,
      });
    }

    if (comparable && b.avgCost > 0 && w.avgCost >= t.ratio * b.avgCost) {
      problems.push({
        kind: "costlier",
        severity: w.avgCost >= 2 * b.avgCost ? "medium" : "low",
        title: `"${g.name}" costing more per trace`,
        detail: `${usd(w.avgCost)} per trace vs ${usd(b.avgCost)} before (${times(w.avgCost, b.avgCost)}).`,
        name: g.name,
        sampleTraceId: null,
        firstSeenMs: null,
        lastSeenMs: g.lastSeenMs,
        count: w.traces,
      });
    } else if (comparable && b.avgTokens > 0 && w.avgTokens >= t.ratio * b.avgTokens) {
      // Growing prompts (history, files, tool output) end in context-limit errors and timeouts.
      problems.push({
        kind: "heavier",
        severity: "low",
        title: `"${g.name}" using more tokens per trace`,
        detail: `${num(w.avgTokens)} tokens per trace vs ${num(b.avgTokens)} before (${times(w.avgTokens, b.avgTokens)}).`,
        name: g.name,
        sampleTraceId: null,
        firstSeenMs: null,
        lastSeenMs: g.lastSeenMs,
        count: w.traces,
      });
    }

    // Regular traffic that stopped: often a broken deploy or exporter rather than a quiet day.
    const expected = (b.traces / baselineHours) * windowHours;
    if (w.traces === 0 && b.traces >= 20 && expected >= 10 && windowHours >= 3) {
      problems.push({
        kind: "went_quiet",
        severity: "medium",
        title: `No "${g.name}" traces in the window`,
        detail: `About ${Math.round(expected)} expected from the baseline (${b.traces} in ${Math.round(baselineHours)} h). Check the app is running and still exporting.`,
        name: g.name,
        sampleTraceId: null,
        firstSeenMs: null,
        lastSeenMs: g.lastSeenMs,
        count: 0,
      });
    }
  }

  for (const m of s.unpricedModels) {
    problems.push({
      kind: "unpriced_model",
      severity: "low",
      title: `No price for model ${m.model}`,
      detail: `${m.generations} calls cost $0. Add a price in Settings → Model prices so spend is counted.`,
      name: m.model,
      sampleTraceId: null,
      firstSeenMs: null,
      lastSeenMs: m.lastHourMs,
      count: m.generations,
    });
  }

  return problems.sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.count - a.count || (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0),
  );
}

/** Uploads of a project that could not be ingested, as one problem. */
export function lostUploads(rows: { first_seen: number; updated_at: number; error: string | null }[]): Problem[] {
  if (rows.length === 0) return [];
  return [
    {
      kind: "lost_upload",
      severity: "high",
      title: `${rows.length} upload${rows.length === 1 ? "" : "s"} could not be stored`,
      detail: `Their traces are missing or incomplete. Last error: ${rows[0]!.error ?? "unknown"}. The dashboard can replay them for 30 days.`,
      name: null,
      sampleTraceId: null,
      firstSeenMs: Math.min(...rows.map((r) => r.first_seen)),
      lastSeenMs: Math.max(...rows.map((r) => r.updated_at)),
      count: rows.length,
    },
  ];
}

/** p95 of a list of numbers (nearest rank); 0 for an empty list. */
export function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!;
}

/** "30m", "24h", "7d", epoch ms, or an ISO timestamp → epoch ms (relative to now). */
export function parseSince(value: unknown, now: number, fallbackMs: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return now - fallbackMs;
  const v = value.trim();
  const rel = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)$/i.exec(v);
  if (rel) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[rel[2]!.toLowerCase() as "m" | "h" | "d" | "w"];
    return now - Number(rel[1]) * unit;
  }
  if (/^\d{12,}$/.test(v)) return Number(v);
  const parsed = Date.parse(v);
  if (Number.isNaN(parsed)) throw new Error(`Can't read the time "${v}". Use 30m, 24h, 7d or an ISO timestamp.`);
  return parsed;
}

/**
 * Groups messages that differ only in ids, numbers or quoted values ("timeout after 30012 ms" and
 * "timeout after 29870 ms" are one problem). Keeps the first 200 characters.
 */
export function normalizeMessage(message: string): string {
  return message
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{16,}\b/gi, "<id>")
    .replace(/\b\d+(\.\d+)?\b/g, "<n>")
    .slice(0, 200);
}
