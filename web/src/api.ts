/** Typed client for the BeeTrace dashboard API (see src/api/routes.ts in the Worker). */

import type { Bucket } from "./range";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      data && typeof data === "object" && "error" in data
        ? String((data as { error: unknown }).error)
        : `${res.status} ${res.statusText}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

// ------------------------------------------------------------------ types

export interface RollupNumbers {
  observations: number;
  errors: number;
  generations: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  other_tokens: number;
  total_tokens: number;
  cost: number;
}

export interface RollupRow extends RollupNumbers {
  bucket: number;
  key: string;
}

/** An upload that failed every retry (its traces are missing or incomplete). */
export interface DeadLetter {
  key: string;
  project_id: string;
  status: "open" | "replaying";
  error: string | null;
  first_seen: number;
  updated_at: number;
}

export interface ProjectRef {
  id: string;
  name: string;
}

export interface Overview {
  from: number;
  to: number;
  bucket: Bucket;
  groupBy: string | null;
  projects: ProjectRef[];
  /** Retired projects left out of an all-projects request. */
  retiredExcluded: number;
  totals: RollupNumbers;
  series: RollupRow[];
}

export interface TopRow {
  value: string;
  observations: number;
  generations: number;
  errors: number;
  total_tokens: number;
  cost: number;
  first_day: number;
  last_day: number;
}

export interface TraceNameCounts {
  from: number;
  to: number;
  total: number;
  data: { name: string; count: number }[];
}

export interface TraceRow {
  trace_id: string;
  project_id: string;
  name: string | null;
  user_id: string | null;
  session_id: string | null;
  tags: string | null;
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
  models: string | null;
}

export interface ObservationLight {
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  name: string;
  type: string;
  start_ms: number;
  end_ms: number | null;
  completion_start_ms: number | null;
  environment: string;
  release: string | null;
  version: string | null;
  trace_name: string | null;
  user_id: string | null;
  session_id: string | null;
  tags: string | null;
  level: string;
  status_message: string | null;
  model: string | null;
  model_parameters: string | null;
  usage: string;
  cost: string;
  cost_source: string | null;
  pricing_tier: string | null;
  total_tokens: number;
  total_cost: number;
  input_chars: number;
  output_chars: number;
  service_name: string | null;
  scope_name: string | null;
  sdk_name: string | null;
  is_root: number;
}

export interface ObservationFull extends ObservationLight {
  input: string | null;
  output: string | null;
  metadata: string | null;
  raw_key: string | null;
  ingested_ms: number;
}

export interface TraceDetail {
  trace: Omit<TraceRow, "project_id"> | null;
  observations: ObservationLight[];
  /** Set when the trace is in long-term storage and that could not be read. */
  fileError?: string;
}

export interface SearchRow {
  project_id: string;
  span_id: string;
  trace_id: string;
  name: string;
  type: string;
  start_ms: number;
  model: string | null;
  level?: string;
  total_cost: number;
  snippet?: string;
  score?: number;
}

export interface ApiKey {
  public_key: string;
  project_id: string;
  hash_scheme: string;
  note: string | null;
  created_at: number;
  last_used_at: number | null;
}

export interface ProjectStats {
  projectId: string | null;
  observations: number;
  oldestObservationMs: number | null;
  /** Newest observation (or newest hourly rollup once observations have expired). */
  lastActivityMs: number | null;
  traces: number;
  databaseBytes: number;
}

export interface Project {
  id: string;
  name: string;
  created_at: number;
  /** Newest trace activity; null if the project never received any. The server orders by it. */
  last_activity_ms: number | null;
  /** When it was retired; null while active. */
  retired_at: number | null;
  /** Newest traces that arrived after it was retired, if any did. */
  received_after_retired_ms: number | null;
  keys: ApiKey[];
  stats: ProjectStats | null;
}

export interface CustomModel {
  id: string;
  project_id: string | null;
  model_name: string;
  match_pattern: string;
  tiers: { name: string; isDefault: boolean; priority: number; prices: Record<string, number> }[];
  source: string | null;
  created_at: number;
}

/** Prices are USD per token (the dialog converts from per-1M). */
export interface ModelPriceInput {
  modelName: string;
  matchPattern?: string;
  prices: Partial<Record<"input" | "output" | "cache_read" | "cache_write", number>>;
}

export interface NewKeys {
  publicKey: string;
  secretKey: string;
}

// ------------------------------------------------------------------ calls

export const api = {
  me: () => request<{ ok: boolean }>("GET", "/api/auth/me"),
  login: (password: string) => request<{ ok: boolean }>("POST", "/api/auth/login", { password }),
  logout: () => request<{ ok: boolean }>("POST", "/api/auth/logout"),

  overview: (p: { from: number; to: number; bucket?: Bucket; groupBy?: string; projectId?: string; includeRetired?: boolean }) =>
    request<Overview>("GET", `/api/overview${qs({ ...p, tz: new Date().getTimezoneOffset() })}`),
  top: (p: { from: number; to: number; dim: string; limit?: number; projectId?: string }) =>
    request<{ dim: string; data: TopRow[] }>("GET", `/api/top${qs(p)}`),
  traceNames: (p: { from: number; to: number; limit?: number; projectId?: string }) =>
    request<TraceNameCounts>("GET", `/api/trace-names${qs(p)}`),
  traces: (p: {
    projectId?: string;
    from?: number;
    to?: number;
    before?: number;
    limit?: number;
    userId?: string;
    sessionId?: string;
    name?: string;
    errorsOnly?: boolean;
  }) => request<{ data: TraceRow[]; nextBefore: number | null }>("GET", `/api/traces${qs(p)}`),
  trace: (projectId: string, traceId: string) =>
    request<TraceDetail>("GET", `/api/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`),
  observation: (projectId: string, spanId: string, traceId: string) =>
    request<ObservationFull>(
      "GET",
      `/api/projects/${encodeURIComponent(projectId)}/observations/${encodeURIComponent(spanId)}${qs({ traceId })}`,
    ),
  search: (p: { q: string; mode: "keyword" | "semantic"; projectId?: string }) =>
    request<{ mode: string; data: SearchRow[]; error?: string }>("GET", `/api/search${qs(p)}`),

  projects: () => request<{ data: Project[]; semanticSearch?: boolean }>("GET", "/api/projects"),
  createProject: (name: string) =>
    request<{ project: { id: string; name: string; created_at: number } } & NewKeys>("POST", "/api/projects", { name }),
  renameProject: (id: string, name: string) =>
    request<{ ok: boolean }>("PATCH", `/api/projects/${encodeURIComponent(id)}`, { name }),
  retireProject: (id: string) => request<{ ok: boolean }>("POST", `/api/projects/${encodeURIComponent(id)}/retire`),
  restoreProject: (id: string) => request<{ ok: boolean }>("POST", `/api/projects/${encodeURIComponent(id)}/restore`),
  createKey: (id: string) => request<NewKeys>("POST", `/api/projects/${encodeURIComponent(id)}/keys`),
  models: (id: string) => request<{ data: CustomModel[] }>("GET", `/api/projects/${encodeURIComponent(id)}/models`),
  createModel: (id: string, body: ModelPriceInput) =>
    request<{ id: string }>("POST", `/api/projects/${encodeURIComponent(id)}/models`, body),
  updateModel: (id: string, modelId: string, body: ModelPriceInput) =>
    request<{ ok: boolean }>("PUT", `/api/projects/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`, body),
  unpricedModels: (id: string) =>
    request<{ days: number; data: { model: string; generations: number; total_tokens: number; last_hour: number }[] }>(
      "GET",
      `/api/projects/${encodeURIComponent(id)}/unpriced-models`,
    ),
  deleteModel: (id: string, modelId: string) =>
    request<{ ok: boolean }>("DELETE", `/api/projects/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`),
  revokeKey: (id: string, publicKey: string) =>
    request<{ ok: boolean }>(
      "DELETE",
      `/api/projects/${encodeURIComponent(id)}/keys/${encodeURIComponent(publicKey)}`,
    ),

  deadLetters: () => request<{ data: DeadLetter[] }>("GET", "/api/dead-letters"),
  replayDeadLetters: () => request<{ queued: number }>("POST", "/api/dead-letters/replay", { all: true }),
};

export function parseJsonSafe<T>(v: string | null | undefined, fallback: T): T {
  if (!v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
