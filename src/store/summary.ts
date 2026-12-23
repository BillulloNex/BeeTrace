/**
 * How a span adds to the usage totals and to the summary row of its trace. Shared by the project
 * store and the history import, so both count the same way.
 */
import { tokenBuckets } from "../pricing/prices";
import type { Observation } from "../types";
import type { TraceIndex } from "./trace-files";

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Preview length in the summary row of a moved trace; the file keeps the full preview. */
const SHORT_PREVIEW_CHARS = 200;

export type Row = Record<string, SqlStorageValue>;

export interface Contribution {
  hour: number;
  day: number;
  model: string;
  type: string;
  environment: string;
  error: number;
  generation: number;
  buckets: ReturnType<typeof tokenBuckets>;
  totalTokens: number;
  cost: number;
  dims: [string, string][];
}

export const ROLLUP_COLUMNS = [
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
] as const;

export function contribution(o: {
  start_ms: number;
  model: string | null;
  type: string;
  environment: string;
  level: string;
  usage: Record<string, number>;
  total_cost: number;
  user_id: string | null;
  session_id: string | null;
  service_name: string | null;
  name: string;
}): Contribution {
  const buckets = tokenBuckets(o.usage);
  const dims: [string, string][] = [];
  if (o.user_id) dims.push(["user", o.user_id]);
  if (o.session_id) dims.push(["session", o.session_id]);
  if (o.service_name) dims.push(["service", o.service_name]);
  if (o.type !== "SPAN") dims.push(["name", `${o.type}:${o.name}`]);
  return {
    hour: Math.floor(o.start_ms / HOUR) * HOUR,
    day: Math.floor(o.start_ms / DAY) * DAY,
    model: o.model ?? "",
    type: o.type,
    environment: o.environment,
    error: o.level === "ERROR" ? 1 : 0,
    generation: o.type === "GENERATION" ? 1 : 0,
    buckets,
    totalTokens: buckets.total,
    cost: o.total_cost || 0,
    dims,
  };
}

/** The rollup contribution of an observation row as stored (needs the CONTRIBUTION_COLUMNS). */
export function storedContribution(r: Row): Contribution {
  return contribution({
    start_ms: Number(r.start_ms),
    model: (r.model as string | null) ?? null,
    type: String(r.type),
    environment: String(r.environment),
    level: String(r.level),
    usage: parseJson<Record<string, number>>(r.usage, {}),
    total_cost: Number(r.total_cost),
    user_id: (r.user_id as string | null) ?? null,
    session_id: (r.session_id as string | null) ?? null,
    service_name: (r.service_name as string | null) ?? null,
    name: String(r.name),
  });
}

export const CONTRIBUTION_COLUMNS = "start_ms, model, type, environment, level, usage, total_cost, user_id, session_id, service_name, name";

export function parseJson<T>(v: SqlStorageValue | undefined, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

/** What a contribution adds to each of the ROLLUP_COLUMNS. */
export function rollupValues(c: Contribution): number[] {
  const b = c.buckets;
  return [1, c.error, c.generation, b.input, b.output, b.cacheRead, b.cacheWrite, b.reasoning, b.other, c.totalTokens, c.cost];
}

/** Values to add per key, where a key is its columns as JSON. */
export type UsageSums = Map<string, number[]>;

export function addSums(sums: UsageSums, key: string, values: number[]): void {
  const sum = sums.get(key);
  if (sum) values.forEach((v, i) => (sum[i]! += v));
  else sums.set(key, [...values]);
}

/** Columns of rollup_daily_dim after its key. */
export const dimValues = (c: Contribution): number[] => [1, c.generation, c.error, c.totalTokens, c.cost];

export interface TraceRow {
  trace_id: string;
  name: string | null;
  user_id: string | null;
  session_id: string | null;
  tags: string[];
  environment: string | null;
  release: string | null;
  start_ms: number;
  end_ms: number;
  observation_count: number;
  generation_count: number;
  error_count: number;
  total_tokens: number;
  total_cost: number;
  input_preview: string | null;
  output_preview: string | null;
  root_span_id: string | null;
  service_name: string | null;
  models: string[];
  /** The trace's current index file in R2, once it was moved there. */
  file: string | null;
}

export function toTraceRow(row: Row): TraceRow {
  return {
    trace_id: String(row.trace_id),
    name: (row.name as string | null) ?? null,
    user_id: (row.user_id as string | null) ?? null,
    session_id: (row.session_id as string | null) ?? null,
    tags: parseJson<string[]>(row.tags, []),
    environment: (row.environment as string | null) ?? null,
    release: (row.release as string | null) ?? null,
    start_ms: Number(row.start_ms),
    end_ms: Number(row.end_ms),
    observation_count: Number(row.observation_count),
    generation_count: Number(row.generation_count),
    error_count: Number(row.error_count),
    total_tokens: Number(row.total_tokens),
    total_cost: Number(row.total_cost),
    input_preview: (row.input_preview as string | null) ?? null,
    output_preview: (row.output_preview as string | null) ?? null,
    root_span_id: (row.root_span_id as string | null) ?? null,
    service_name: (row.service_name as string | null) ?? null,
    models: parseJson<string[]>(row.models, []),
    file: (row.file as string | null) ?? null,
  };
}

export function emptyTrace(traceId: string): TraceRow {
  return {
    trace_id: traceId,
    name: null,
    user_id: null,
    session_id: null,
    tags: [],
    environment: null,
    release: null,
    start_ms: Number.POSITIVE_INFINITY,
    end_ms: 0,
    observation_count: 0,
    generation_count: 0,
    error_count: 0,
    total_tokens: 0,
    total_cost: 0,
    input_preview: null,
    output_preview: null,
    root_span_id: null,
    service_name: null,
    models: [],
    file: null,
  };
}

type SummarySpan = Pick<
  Observation,
  | "spanId" | "startTime" | "endTime" | "traceName" | "name" | "isRoot" | "userId" | "sessionId" | "environment" | "release"
  | "serviceName" | "tags" | "model" | "input" | "output" | "traceInput" | "traceOutput"
>;

/** Adds one span to the summary of its trace. */
export function mergeIntoTrace(t: TraceRow, o: SummarySpan, c: Contribution): void {
  t.observation_count += 1;
  t.generation_count += c.generation;
  t.error_count += c.error;
  t.total_tokens += c.totalTokens;
  t.total_cost += c.cost;
  t.start_ms = Math.min(t.start_ms, o.startTime);
  t.end_ms = Math.max(t.end_ms, o.endTime ?? o.startTime);
  if (o.traceName) t.name = o.traceName;
  else if (!t.name && o.isRoot) t.name = o.name;
  t.user_id ??= o.userId;
  t.session_id ??= o.sessionId;
  if (!t.environment || (t.environment === "default" && o.environment !== "default")) t.environment = o.environment;
  t.release ??= o.release;
  t.service_name ??= o.serviceName;
  for (const tag of o.tags) if (!t.tags.includes(tag)) t.tags.push(tag);
  if (o.model && !t.models.includes(o.model)) t.models.push(o.model);
  if (o.isRoot) t.root_span_id = o.spanId;
  if (o.traceInput) t.input_preview = o.traceInput.slice(0, PREVIEW_CHARS);
  else if (!t.input_preview && o.isRoot && o.input) t.input_preview = o.input.slice(0, PREVIEW_CHARS);
  if (o.traceOutput) t.output_preview = o.traceOutput.slice(0, PREVIEW_CHARS);
  else if (o.isRoot && o.output) t.output_preview = o.output.slice(0, PREVIEW_CHARS);
}

/** A preview for the summary row of a moved trace: the readable start of the text. */
export function shortPreview(text: string | null): string | null {
  if (text === null || text.length <= SHORT_PREVIEW_CHARS) return text;
  // Usually JSON that was cut off, so it can't be parsed: take its text values one by one.
  let out = "";
  if (/^\s*[[{]/.test(text)) {
    for (const m of text.matchAll(/(?:"(\w+)"\s*:\s*)?"((?:[^"\\]|\\.)*)(?:"(?!\s*:)|$)/g)) {
      if (m[1] === "role" || m[1] === "type" || m[1] === "id" || !m[2]) continue;
      out += `${m[2].replace(/\\[nrt]/g, " ").replace(/\\(["\\/])/g, "$1")} `;
      if (out.length >= SHORT_PREVIEW_CHARS) break;
    }
  }
  return (out.trim() || text.trim() || text).slice(0, SHORT_PREVIEW_CHARS);
}

export const PREVIEW_CHARS = 2000;

/** The previews as they were before the summary row was shortened, unless they changed since. */
export function fullPreviews(trace: Row, index: TraceIndex): { input_preview: string | null; output_preview: string | null } {
  const pick = (column: "input_preview" | "output_preview") => {
    const now = (trace[column] as string | null) ?? null;
    const full = (index.trace[column] as string | null) ?? null;
    return now === shortPreview(full) ? full : now;
  };
  return { input_preview: pick("input_preview"), output_preview: pick("output_preview") };
}
