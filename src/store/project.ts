/**
 * One Durable Object per project. It is the source of truth for:
 *  - recent spans (the "hot window": HOT_DAYS, or less when the store is nearly full); older traces
 *    move to files in R2 and are read back from there (trace-files.ts),
 *  - the summary row of every trace, kept forever,
 *  - exact token / cost rollups (kept forever, updated in the same transaction as the span),
 *  - keyword search (SQLite FTS5).
 *
 * Re-delivered spans (queue retries, SDK retries) are detected by span id + content hash,
 * and a changed span subtracts its old contribution before adding the new one, so totals
 * never double count.
 */
import { DurableObject } from "cloudflare:workers";
import { intVar, type Env } from "../env";
import type { ObservationPatch, TracePatch } from "../ingest/langfuse-batch";
import { calculateCost, tokenBuckets, type ModelPrice } from "../pricing/prices";
import type { Level, Observation, ObservationType } from "../types";
import { BUCKET_MS, isSubHour, type Bucket } from "./buckets";
import { fnv1a, pack, readableText, unpack, type PackedText } from "./codec";
import { countTraceNames, type TraceNameCount } from "./trace-names";
import { alert, errorText } from "../alert";
import { lightSpan, readIndex, readSpan, TraceFileWriter, type SpanRow, type TraceIndex } from "./trace-files";
import { normalizeMessage, p95, type IssueGroup, type Signals, type TraceGroup } from "../watch/problems";

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Ranges up to this long are counted exactly from observations in dimTop (rollups are per day). */
const EXACT_DIM_SPAN_MS = 2 * DAY;
const SCHEMA_VERSION = 1;

/** How often a store looks for traces to move. */
const MOVE_EVERY = HOUR;
/** How long one alarm run keeps working before it hands over to the next one. */
const ALARM_BUDGET = 60_000;
/** Above the first size, traces move to R2 before they are HOT_DAYS old, until the store is under the second. */
const FULL_BYTES = 7e9;
const TARGET_BYTES = 6.5e9;
/** A trace is left alone until nothing was added to it for this long. */
const QUIET = HOUR;
/** Small traces are moved a few at a time, up to this much content together. */
const MOVE_TOGETHER = 8;
const MOVE_TOGETHER_CHARS = 4_000_000;
/** Preview length in the summary row of a moved trace; the file keeps the full preview. */
const SHORT_PREVIEW_CHARS = 200;
/** Vectorize refuses more ids than this in one call. */
const VECTOR_DELETE_BATCH = 100;

type Row = Record<string, SqlStorageValue>;

interface Contribution {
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

export interface EmbedCandidate {
  spanId: string;
  traceId: string;
  type: string;
  model: string | null;
  startTime: number;
  text: string;
}

/** What one round of moving did, for the log. */
interface MoveRun {
  traces: number;
  spans: number;
  bytes: number;
  failed: number;
  firstError: string | null;
  /** Moved traces opened again and compared with what they looked like before. */
  reopened: number;
  /** Latest span start among the traces moved. */
  through: number;
}

export interface IngestResult {
  inserted: number;
  updated: number;
  unchanged: number;
  embed: EmbedCandidate[];
}

export interface TraceQuery {
  from?: number;
  to?: number;
  before?: number;
  limit?: number;
  userId?: string;
  sessionId?: string;
  name?: string;
  environment?: string;
  errorsOnly?: boolean;
}

export interface RollupQuery {
  from: number;
  to: number;
  bucket: Bucket;
  groupBy?: "model" | "type" | "environment" | null;
  /** Viewer's offset from UTC in minutes (JS getTimezoneOffset), so day buckets follow local midnight. */
  tzOffsetMin?: number;
}

const ROLLUP_COLUMNS = [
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

const OBS_LIGHT_COLUMNS = `span_id, trace_id, parent_span_id, name, type, start_ms, end_ms, completion_start_ms,
  environment, release, version, trace_name, user_id, session_id, tags, level, status_message, model,
  model_parameters, usage, cost, cost_source, pricing_tier, total_tokens, total_cost, input_chars, output_chars,
  service_name, scope_name, sdk_name, is_root`;

function contribution(o: {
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
function storedContribution(r: Row): Contribution {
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

const CONTRIBUTION_COLUMNS = "start_ms, model, type, environment, level, usage, total_cost, user_id, session_id, service_name, name";

function parseJson<T>(v: SqlStorageValue | undefined, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

function ftsQuery(q: string): string {
  return q
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(" ");
}

interface TraceRow {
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

/** What identifies a stored version of a span: a copy is only good for exactly these. */
const VERSION_COLUMNS = "rowid AS rid, span_id, hash, total_cost, ingested_ms";
const versionOf = (rows: Row[]) => rows.map((r) => `${r.rid}|${r.span_id}|${r.hash}|${r.total_cost}|${r.ingested_ms}`).join("\n");

/** A preview for the summary row of a moved trace: the readable start of the text. */
function shortPreview(text: string | null): string | null {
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

const PREVIEW_CHARS = 2000;

export class ProjectStore extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);
    // Search vectors of deleted spans, still to be removed from Vectorize.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS vector_deletes (span_id TEXT PRIMARY KEY)`);
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = 'schema_version'`).toArray()[0];
    const version = row ? Number(row.value) : 0;
    if (version < SCHEMA_VERSION) this.createTables();
    // Adding a column doesn't rewrite the table, so it is quick on a store of any size.
    const traces = this.sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'traces'`).one();
    if (!/\bfile TEXT\b/.test(String(traces.sql))) this.sql.exec(`ALTER TABLE traces ADD COLUMN file TEXT`);
  }

  private createTables(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS observations (
        span_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        start_ms REAL NOT NULL,
        end_ms REAL,
        completion_start_ms REAL,
        environment TEXT NOT NULL,
        release TEXT,
        version TEXT,
        trace_name TEXT,
        user_id TEXT,
        session_id TEXT,
        tags TEXT,
        level TEXT NOT NULL,
        status_message TEXT,
        model TEXT,
        model_parameters TEXT,
        usage TEXT NOT NULL,
        cost TEXT NOT NULL,
        cost_source TEXT,
        pricing_tier TEXT,
        total_tokens REAL NOT NULL,
        total_cost REAL NOT NULL,
        input TEXT,
        input_gz BLOB,
        output TEXT,
        output_gz BLOB,
        input_chars INTEGER NOT NULL DEFAULT 0,
        output_chars INTEGER NOT NULL DEFAULT 0,
        metadata TEXT,
        service_name TEXT,
        scope_name TEXT,
        sdk_name TEXT,
        is_root INTEGER NOT NULL,
        raw_key TEXT,
        hash TEXT NOT NULL,
        embedded INTEGER NOT NULL DEFAULT 0,
        ingested_ms REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS obs_trace ON observations(trace_id, start_ms);
      CREATE INDEX IF NOT EXISTS obs_start ON observations(start_ms);

      CREATE TABLE IF NOT EXISTS traces (
        trace_id TEXT PRIMARY KEY,
        name TEXT,
        user_id TEXT,
        session_id TEXT,
        tags TEXT,
        environment TEXT,
        release TEXT,
        start_ms REAL NOT NULL,
        end_ms REAL NOT NULL,
        observation_count INTEGER NOT NULL,
        generation_count INTEGER NOT NULL,
        error_count INTEGER NOT NULL,
        total_tokens REAL NOT NULL,
        total_cost REAL NOT NULL,
        input_preview TEXT,
        output_preview TEXT,
        root_span_id TEXT,
        service_name TEXT,
        models TEXT,
        updated_ms REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS traces_start ON traces(start_ms);
      CREATE INDEX IF NOT EXISTS traces_session ON traces(session_id, start_ms);
      CREATE INDEX IF NOT EXISTS traces_user ON traces(user_id, start_ms);

      CREATE TABLE IF NOT EXISTS rollup_hourly (
        hour INTEGER NOT NULL,
        model TEXT NOT NULL,
        type TEXT NOT NULL,
        environment TEXT NOT NULL,
        observations INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        generations INTEGER NOT NULL DEFAULT 0,
        input_tokens REAL NOT NULL DEFAULT 0,
        output_tokens REAL NOT NULL DEFAULT 0,
        cache_read_tokens REAL NOT NULL DEFAULT 0,
        cache_write_tokens REAL NOT NULL DEFAULT 0,
        reasoning_tokens REAL NOT NULL DEFAULT 0,
        other_tokens REAL NOT NULL DEFAULT 0,
        total_tokens REAL NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (hour, model, type, environment)
      );

      CREATE TABLE IF NOT EXISTS rollup_daily_dim (
        day INTEGER NOT NULL,
        dim TEXT NOT NULL,
        value TEXT NOT NULL,
        observations INTEGER NOT NULL DEFAULT 0,
        generations INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        total_tokens REAL NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, dim, value)
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS obs_fts USING fts5(name, content, tokenize = 'porter unicode61');
    `);
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`, String(SCHEMA_VERSION));
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, key, value);
  }

  private getMeta(key: string): string | null {
    const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, key).toArray()[0];
    return row ? String(row.value) : null;
  }

  // ---------------------------------------------------------------- ingest

  async ingest(projectId: string, observations: Observation[]): Promise<IngestResult> {
    if (!this.getMeta("project_id")) this.setMeta("project_id", projectId);

    // Async work (hashing, compression) happens before the synchronous transaction.
    const prepared = await Promise.all(
      observations.map(async (o) => {
        const { rawKey: _r, ingestedAt: _i, ...hashed } = o;
        const hash = fnv1a(JSON.stringify(hashed));
        const [input, output] = await Promise.all([pack(o.input), pack(o.output)]);
        return { o, hash, input, output };
      }),
    );

    const ids = [...new Set(observations.map((o) => o.traceId))];
    for (let attempt = 0; ; attempt++) {
      // Spans can arrive for a trace that was moved to R2 (late, or delivered again): what is there
      // counts as stored. If the trace moves while its file is read, read it again.
      const files = this.traceFiles(ids);
      const moved = await this.movedSpans(files);
      const result: IngestResult = { inserted: 0, updated: 0, unchanged: 0, embed: [] };
      const done = this.ctx.storage.transactionSync(() => {
        const now = this.traceFiles(ids);
        if (now.size !== files.size || [...now].some(([id, file]) => files.get(id) !== file)) return false;
        const traces = new Map<string, TraceRow>();
        for (const p of prepared) {
          const r = this.upsertObservation(p.o, p.hash, p.input, p.output, traces, moved);
          if (r === "unchanged") result.unchanged++;
          else {
            if (r === "inserted") result.inserted++;
            else result.updated++;
            const candidate = this.embedCandidate(p.o);
            if (candidate) result.embed.push(candidate);
          }
        }
        for (const t of traces.values()) this.writeTrace(t);
        return true;
      });
      if (done) {
        await this.alarmWithin(HOUR);
        return result;
      }
      if (attempt >= 5) throw new Error("traces kept moving while their spans were stored; try again");
    }
  }

  /** The R2 file of each of these traces that was moved. */
  private traceFiles(traceIds: string[]): Map<string, string> {
    const out = new Map<string, string>();
    for (let i = 0; i < traceIds.length; i += 100) {
      const chunk = traceIds.slice(i, i + 100);
      for (const r of this.sql.exec(`SELECT trace_id, file FROM traces WHERE file IS NOT NULL AND trace_id IN (${chunk.map(() => "?").join(",")})`, ...chunk)) {
        out.set(String(r.trace_id), String(r.file));
      }
    }
    return out;
  }

  /** The spans in those files, by span id. Throws when one can't be read, so the upload is retried. */
  private async movedSpans(files: Map<string, string>): Promise<Map<string, SpanRow>> {
    const out = new Map<string, SpanRow>();
    for (const [traceId, file] of files) for (const s of (await this.readTraceFile(traceId, file)).spans) out.set(s.span_id, lightSpan(s));
    return out;
  }

  private readTraceFile(traceId: string, file: string): Promise<TraceIndex> {
    if (!this.env.TRACES) throw new Error("the TRACES bucket binding is missing");
    return readIndex(this.env.TRACES, this.getMeta("project_id") ?? "", traceId, file);
  }

  /** Makes sure an alarm runs within `ms`. Also restarts one that Cloudflare gave up retrying. */
  private async alarmWithin(ms: number): Promise<void> {
    const at = Date.now() + ms;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /** Called hourly for every project, so one without traffic moves its old traces too. */
  async keepAlarm(): Promise<void> {
    await this.alarmWithin(60_000);
  }

  /**
   * Applies Langfuse batch-ingestion events: merges partial observation patches with stored
   * observations (create + later update), fills trace-level fields (user, session, name,
   * tags) onto observations so rollups attribute them, then ingests through the normal path.
   */
  async applyLangfuseBatch(
    projectId: string,
    patches: ObservationPatch[],
    tracePatches: TracePatch[],
    customModels: ModelPrice[] = [],
  ): Promise<IngestResult> {
    if (!this.getMeta("project_id")) this.setMeta("project_id", projectId);
    const traceFields = new Map<string, TracePatch>();
    for (const t of tracePatches) traceFields.set(t.traceId, { ...traceFields.get(t.traceId), ...stripUndefined(t) });

    // Merge patches for the same observation within this batch, in order.
    const merged = new Map<string, ObservationPatch>();
    for (const p of patches) {
      const prev = merged.get(p.spanId);
      merged.set(p.spanId, prev ? { ...p, fields: { ...prev.fields, ...stripUndefined(p.fields) } } : { ...p, fields: stripUndefined(p.fields) });
    }

    const now = Date.now();
    const observations: Observation[] = [];
    for (const p of merged.values()) {
      const existing = await this.getObservation(p.spanId, p.traceId);
      const base: Observation = existing ? rowToObservation(projectId, existing) : emptyObservation(projectId, p.spanId, p.traceId, now);
      const f = p.fields;
      const traceRow = this.sql.exec(`SELECT name, user_id, session_id, tags, environment FROM traces WHERE trace_id = ?`, p.traceId).toArray()[0];
      const tp = traceFields.get(p.traceId);
      const o: Observation = {
        ...base,
        traceId: p.traceId,
        parentSpanId: f.parentSpanId !== undefined ? f.parentSpanId : base.parentSpanId,
        name: f.name ?? base.name,
        type: f.type ?? base.type,
        startTime: f.startTime ?? base.startTime,
        endTime: f.endTime !== undefined ? f.endTime : base.endTime,
        completionStartTime: f.completionStartTime !== undefined ? f.completionStartTime : base.completionStartTime,
        environment: f.environment ?? tp?.environment ?? base.environment,
        version: f.version !== undefined ? f.version : base.version,
        level: f.level ?? base.level,
        statusMessage: f.statusMessage !== undefined ? f.statusMessage : base.statusMessage,
        model: f.model !== undefined ? f.model : base.model,
        modelParameters: f.modelParameters !== undefined ? f.modelParameters : base.modelParameters,
        usage: f.usage ?? base.usage,
        input: f.input !== undefined ? f.input : base.input,
        output: f.output !== undefined ? f.output : base.output,
        metadata: f.metadata ? { ...base.metadata, ...f.metadata } : base.metadata,
        userId: base.userId ?? tp?.userId ?? ((traceRow?.user_id as string | null) ?? null),
        sessionId: base.sessionId ?? tp?.sessionId ?? ((traceRow?.session_id as string | null) ?? null),
        traceName: tp?.name ?? base.traceName,
        tags: tp?.tags ?? base.tags,
        traceInput: tp?.input ?? null,
        traceOutput: tp?.output ?? null,
        release: tp?.release ?? base.release,
        isRoot: (f.parentSpanId !== undefined ? f.parentSpanId : base.parentSpanId) === null,
        rawKey: "langfuse-batch",
        ingestedAt: now,
      };
      const providedCost =
        f.providedCost !== undefined ? f.providedCost : base.costSource === "provided" ? base.cost : null;
      const priced = calculateCost({
        model: o.model,
        usage: o.usage,
        providedCost,
        modelParameters: o.modelParameters,
        metadata: o.metadata,
        custom: customModels,
      });
      o.cost = priced.cost;
      o.costSource = priced.source;
      o.pricingTier = priced.tier;
      o.totalCost = priced.total;
      o.totalTokens = o.usage.total ?? Object.entries(o.usage).reduce((s, [k, v]) => (k === "total" ? s : s + v), 0);
      observations.push(o);
    }

    const result = observations.length > 0 ? await this.ingest(projectId, observations) : { inserted: 0, updated: 0, unchanged: 0, embed: [] };

    // Trace-level fields (also for traces that have no observations yet).
    this.ctx.storage.transactionSync(() => {
      for (const [traceId, tp] of traceFields) {
        const cache = new Map<string, TraceRow>();
        const t = this.loadTrace(traceId, cache);
        if (tp.name) t.name = tp.name;
        if (tp.userId) t.user_id = tp.userId;
        if (tp.sessionId) t.session_id = tp.sessionId;
        if (tp.environment) t.environment = tp.environment;
        if (tp.release) t.release = tp.release;
        for (const tag of tp.tags ?? []) if (!t.tags.includes(tag)) t.tags.push(tag);
        if (tp.input) t.input_preview = tp.input.slice(0, PREVIEW_CHARS);
        if (tp.output) t.output_preview = tp.output.slice(0, PREVIEW_CHARS);
        if (!Number.isFinite(t.start_ms) && tp.timestamp) t.start_ms = tp.timestamp;
        if (t.end_ms === 0 && tp.timestamp) t.end_ms = tp.timestamp;
        this.writeTrace(t);
      }
    });
    return result;
  }

  private upsertObservation(
    o: Observation,
    hash: string,
    input: PackedText,
    output: PackedText,
    traces: Map<string, TraceRow>,
    moved: Map<string, SpanRow>,
  ): "inserted" | "updated" | "unchanged" {
    const local = this.sql
      .exec(
        `SELECT rowid AS rid, hash, trace_id, type, model, environment, start_ms, end_ms, level, usage, total_cost,
                total_tokens, user_id, session_id, service_name, name, ingested_ms
         FROM observations WHERE span_id = ?`,
        o.spanId,
      )
      .toArray()[0];
    const existing: Row | undefined = local ?? moved.get(o.spanId);
    if (existing && existing.hash === hash) return "unchanged";
    // An upload that was delayed or replayed must not replace a newer version of the span.
    if (existing && Number(existing.ingested_ms) > o.ingestedAt) return "unchanged";

    const trace = this.loadTrace(o.traceId, traces);
    if (existing) {
      const old = storedContribution(existing);
      this.applyContribution(old, -1);
      // A span moved to another trace (should not happen) is accounted on the new trace only.
      if (existing.trace_id === o.traceId) {
        trace.observation_count -= 1;
        trace.generation_count -= old.generation;
        trace.error_count -= old.error;
        trace.total_tokens -= old.totalTokens;
        trace.total_cost -= old.cost;
      }
    }

    this.sql.exec(
      `INSERT INTO observations (
         span_id, trace_id, parent_span_id, name, type, start_ms, end_ms, completion_start_ms, environment, release,
         version, trace_name, user_id, session_id, tags, level, status_message, model, model_parameters, usage, cost,
         cost_source, pricing_tier, total_tokens, total_cost, input, input_gz, output, output_gz, input_chars,
         output_chars, metadata, service_name, scope_name, sdk_name, is_root, raw_key, hash, embedded, ingested_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(span_id) DO UPDATE SET
         trace_id = excluded.trace_id, parent_span_id = excluded.parent_span_id, name = excluded.name,
         type = excluded.type, start_ms = excluded.start_ms, end_ms = excluded.end_ms,
         completion_start_ms = excluded.completion_start_ms, environment = excluded.environment,
         release = excluded.release, version = excluded.version, trace_name = excluded.trace_name,
         user_id = excluded.user_id, session_id = excluded.session_id, tags = excluded.tags, level = excluded.level,
         status_message = excluded.status_message, model = excluded.model, model_parameters = excluded.model_parameters,
         usage = excluded.usage, cost = excluded.cost, cost_source = excluded.cost_source,
         pricing_tier = excluded.pricing_tier, total_tokens = excluded.total_tokens, total_cost = excluded.total_cost,
         input = excluded.input, input_gz = excluded.input_gz, output = excluded.output, output_gz = excluded.output_gz,
         input_chars = excluded.input_chars, output_chars = excluded.output_chars, metadata = excluded.metadata,
         service_name = excluded.service_name, scope_name = excluded.scope_name, sdk_name = excluded.sdk_name,
         is_root = excluded.is_root, raw_key = excluded.raw_key, hash = excluded.hash, embedded = 0,
         ingested_ms = excluded.ingested_ms`,
      o.spanId,
      o.traceId,
      o.parentSpanId,
      o.name,
      o.type,
      o.startTime,
      o.endTime,
      o.completionStartTime,
      o.environment,
      o.release,
      o.version,
      o.traceName,
      o.userId,
      o.sessionId,
      o.tags.length ? JSON.stringify(o.tags) : null,
      o.level,
      o.statusMessage,
      o.model,
      o.modelParameters ? JSON.stringify(o.modelParameters) : null,
      JSON.stringify(o.usage),
      JSON.stringify(o.cost),
      o.costSource,
      o.pricingTier,
      o.totalTokens,
      o.totalCost,
      input.text,
      input.gz,
      output.text,
      output.gz,
      o.input?.length ?? 0,
      o.output?.length ?? 0,
      JSON.stringify(o.metadata),
      o.serviceName,
      o.scopeName,
      o.sdkName,
      o.isRoot ? 1 : 0,
      o.rawKey,
      hash,
      o.ingestedAt,
    );

    const rowid = local
      ? Number(local.rid)
      : Number(this.sql.exec(`SELECT rowid AS rid FROM observations WHERE span_id = ?`, o.spanId).one().rid);
    this.indexText(rowid, o, local !== undefined);

    const next = contribution({
      start_ms: o.startTime,
      model: o.model,
      type: o.type,
      environment: o.environment,
      level: o.level,
      usage: o.usage,
      total_cost: o.totalCost,
      user_id: o.userId,
      session_id: o.sessionId,
      service_name: o.serviceName,
      name: o.name,
    });
    this.applyContribution(next, 1);
    this.mergeIntoTrace(trace, o, next);
    return existing ? "updated" : "inserted";
  }

  private indexText(rowid: number, o: Observation, replace: boolean): void {
    if (replace) this.sql.exec(`DELETE FROM obs_fts WHERE rowid = ?`, rowid);
    let content = "";
    if (o.type === "GENERATION" || o.type === "AGENT" || o.type === "EMBEDDING") {
      content = `${readableText(o.input, 16_000, true)}\n${readableText(o.output, 16_000)}`;
    } else if (o.type === "TOOL") {
      content = `${readableText(o.input, 4_000)}\n${readableText(o.output, 4_000)}`;
    }
    if (o.statusMessage) content += `\n${o.statusMessage}`;
    if (o.model) content += `\n${o.model}`;
    this.sql.exec(`INSERT INTO obs_fts (rowid, name, content) VALUES (?, ?, ?)`, rowid, o.name, content.trim());
  }

  private applyContribution(c: Contribution, sign: 1 | -1): void {
    const b = c.buckets;
    const values = [1, c.error, c.generation, b.input, b.output, b.cacheRead, b.cacheWrite, b.reasoning, b.other, c.totalTokens, c.cost].map(
      (v) => v * sign,
    );
    this.sql.exec(
      `INSERT INTO rollup_hourly (hour, model, type, environment, ${ROLLUP_COLUMNS.join(", ")})
       VALUES (?, ?, ?, ?, ${ROLLUP_COLUMNS.map(() => "?").join(", ")})
       ON CONFLICT(hour, model, type, environment) DO UPDATE SET
       ${ROLLUP_COLUMNS.map((col) => `${col} = ${col} + excluded.${col}`).join(", ")}`,
      c.hour,
      c.model,
      c.type,
      c.environment,
      ...values,
    );
    for (const [dim, value] of c.dims) {
      this.sql.exec(
        `INSERT INTO rollup_daily_dim (day, dim, value, observations, generations, errors, total_tokens, cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, dim, value) DO UPDATE SET
           observations = observations + excluded.observations, generations = generations + excluded.generations,
           errors = errors + excluded.errors, total_tokens = total_tokens + excluded.total_tokens,
           cost = cost + excluded.cost`,
        c.day,
        dim,
        value,
        sign,
        c.generation * sign,
        c.error * sign,
        c.totalTokens * sign,
        c.cost * sign,
      );
    }
  }

  private loadTrace(traceId: string, cache: Map<string, TraceRow>): TraceRow {
    const cached = cache.get(traceId);
    if (cached) return cached;
    const row = this.sql.exec(`SELECT * FROM traces WHERE trace_id = ?`, traceId).toArray()[0];
    const t: TraceRow = row
      ? {
          trace_id: traceId,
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
        }
      : {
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
    cache.set(traceId, t);
    return t;
  }

  private mergeIntoTrace(t: TraceRow, o: Observation, c: Contribution): void {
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

  private writeTrace(t: TraceRow): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO traces (trace_id, name, user_id, session_id, tags, environment, release, start_ms, end_ms,
         observation_count, generation_count, error_count, total_tokens, total_cost, input_preview, output_preview,
         root_span_id, service_name, models, updated_ms, file)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.trace_id,
      t.name,
      t.user_id,
      t.session_id,
      JSON.stringify(t.tags),
      t.environment,
      t.release,
      Number.isFinite(t.start_ms) ? t.start_ms : t.end_ms,
      t.end_ms,
      t.observation_count,
      t.generation_count,
      t.error_count,
      t.total_tokens,
      t.total_cost,
      t.input_preview,
      t.output_preview,
      t.root_span_id,
      t.service_name,
      JSON.stringify(t.models),
      Date.now(),
      t.file,
    );
  }

  private embedCandidate(o: Observation): EmbedCandidate | null {
    if (o.type !== "GENERATION" && o.type !== "AGENT") return null;
    const input = readableText(o.input, 4_000, true);
    const output = readableText(o.output, 4_000);
    if (!input && !output) return null;
    return {
      spanId: o.spanId,
      traceId: o.traceId,
      type: o.type,
      model: o.model,
      startTime: o.startTime,
      text: `${o.name}${o.model ? ` (${o.model})` : ""}\n${input}\n---\n${output}`.slice(0, 8_000),
    };
  }

  async markEmbedded(spanIds: string[]): Promise<void> {
    for (let i = 0; i < spanIds.length; i += 100) {
      const chunk = spanIds.slice(i, i + 100);
      this.sql.exec(`UPDATE observations SET embedded = 1 WHERE span_id IN (${chunk.map(() => "?").join(",")})`, ...chunk);
    }
  }

  // ---------------------------------------------------------------- queries

  async listTraces(q: TraceQuery): Promise<Row[]> {
    const where: string[] = [];
    const args: SqlStorageValue[] = [];
    if (q.from !== undefined) {
      where.push("start_ms >= ?");
      args.push(q.from);
    }
    if (q.to !== undefined) {
      where.push("start_ms < ?");
      args.push(q.to);
    }
    if (q.before !== undefined) {
      where.push("start_ms < ?");
      args.push(q.before);
    }
    if (q.userId) {
      where.push("user_id = ?");
      args.push(q.userId);
    }
    if (q.sessionId) {
      where.push("session_id = ?");
      args.push(q.sessionId);
    }
    if (q.name) {
      where.push("name = ?");
      args.push(q.name);
    }
    if (q.environment) {
      where.push("environment = ?");
      args.push(q.environment);
    }
    if (q.errorsOnly) where.push("error_count > 0");
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 500);
    return this.sql
      .exec(
        `SELECT * FROM traces ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY start_ms DESC LIMIT ?`,
        ...args,
        limit,
      )
      .toArray();
  }

  /** A trace and its spans, from the store, R2 or both. `fileError` says when the R2 part can't be read. */
  async getTrace(traceId: string): Promise<{ trace: Row | null; observations: Row[]; fileError?: string }> {
    const trace = this.sql.exec(`SELECT * FROM traces WHERE trace_id = ?`, traceId).toArray()[0] ?? null;
    const observations = this.sql
      .exec(`SELECT ${OBS_LIGHT_COLUMNS} FROM observations WHERE trace_id = ? ORDER BY start_ms LIMIT 10000`, traceId)
      .toArray();
    if (!trace?.file) return { trace, observations };
    try {
      const index = await this.readTraceFile(traceId, String(trace.file));
      const here = new Set(observations.map((o) => o.span_id));
      for (const s of index.spans) {
        if (here.has(s.span_id)) continue;
        const { hash: _h, raw_key: _r, ingested_ms: _i, ...light } = lightSpan(s);
        observations.push(light);
      }
      observations.sort((a, b) => Number(a.start_ms) - Number(b.start_ms));
      return { trace: { ...trace, ...this.fullPreviews(trace, index) }, observations: observations.slice(0, 10_000) };
    } catch (err) {
      return { trace, observations, fileError: errorText(err) };
    }
  }

  /** The previews as they were before the summary row was shortened, unless they changed since. */
  private fullPreviews(trace: Row, index: TraceIndex): { input_preview: string | null; output_preview: string | null } {
    const pick = (column: "input_preview" | "output_preview") => {
      const now = (trace[column] as string | null) ?? null;
      const full = (index.trace[column] as string | null) ?? null;
      return now === shortPreview(full) ? full : now;
    };
    return { input_preview: pick("input_preview"), output_preview: pick("output_preview") };
  }

  /** One span in full. A span that was moved to R2 is only found with its trace id. */
  async getObservation(spanId: string, traceId?: string): Promise<Row | null> {
    const row = this.sql.exec(`SELECT * FROM observations WHERE span_id = ?`, spanId).toArray()[0];
    if (row) {
      const { hash: _h, ...rest } = await this.fullRow(row);
      return rest;
    }
    const file = traceId ? this.traceFiles([traceId]).get(traceId) : undefined;
    if (!traceId || !file) return null;
    const found = await readSpan(this.env.TRACES!, await this.readTraceFile(traceId, file), spanId);
    if (!found) return null;
    const { hash: _h, ...rest } = found;
    return rest;
  }

  /** A stored row with its input and output unpacked. */
  private async fullRow(row: Row): Promise<Row> {
    const { input_gz, output_gz, embedded: _e, ...rest } = row;
    return { ...rest, input: await unpack(row.input, input_gz), output: await unpack(row.output, output_gz) };
  }

  async getObservationsLight(spanIds: string[]): Promise<Row[]> {
    if (spanIds.length === 0) return [];
    const ids = spanIds.slice(0, 200);
    return this.sql
      .exec(`SELECT ${OBS_LIGHT_COLUMNS} FROM observations WHERE span_id IN (${ids.map(() => "?").join(",")})`, ...ids)
      .toArray();
  }

  async search(q: string, limit = 50): Promise<Row[]> {
    const match = ftsQuery(q);
    if (!match) return [];
    return this.sql
      .exec(
        `SELECT o.span_id, o.trace_id, o.name, o.type, o.start_ms, o.model, o.level, o.total_cost,
                snippet(obs_fts, 1, '«', '»', '…', 24) AS snippet
         FROM obs_fts JOIN observations o ON o.rowid = obs_fts.rowid
         WHERE obs_fts MATCH ? ORDER BY rank LIMIT ?`,
        match,
        Math.min(limit, 200),
      )
      .toArray();
  }

  /** Every span that started since this time is in the store; counting older ones takes the rollups. */
  completeFrom(): number {
    return Math.max(Date.now() - intVar(this.env.HOT_DAYS, 14) * DAY, Number(this.getMeta("moved_through_ms") ?? 0) + 1);
  }

  async rollups(q: RollupQuery): Promise<Row[]> {
    const size = BUCKET_MS[q.bucket];
    // Local midnight = UTC midnight + offset (getTimezoneOffset is UTC minus local, e.g. 300 for EST).
    const shift = q.bucket === "day" ? Math.round(Math.max(-840, Math.min(840, q.tzOffsetMin ?? 0))) * 60_000 : 0;
    const merged = new Map<string, Row>();

    // Sub-hour buckets can't come from the hourly rollups: every observation in [from, to) is
    // counted where it starts. The API only asks for them inside the hot window (see buckets.ts).
    if (isSubHour(q.bucket)) {
      this.addObservations(merged, q.from, q.to, size, shift, q.groupBy);
      return [...merged.values()].sort((a, b) => Number(a.bucket) - Number(b.bucket));
    }

    const key = q.groupBy === "model" || q.groupBy === "type" || q.groupBy === "environment" ? q.groupBy : "''";
    // Rollups are hourly. Whole hours inside [from, to) come from them; the partial hours at either
    // end come from the spans themselves, so "past 7 days" starts at the exact minute like Langfuse.
    // An edge older than the hot window (spans deleted) falls back to its whole hour.
    const hotCutoff = this.completeFrom();
    const exact: [number, number][] = [];
    let rFrom = Math.ceil(q.from / HOUR) * HOUR;
    let rTo = Math.floor(q.to / HOUR) * HOUR;
    if (rFrom >= rTo) {
      if (q.from >= hotCutoff) {
        exact.push([q.from, q.to]);
        rFrom = rTo = 0;
      } else {
        rFrom = Math.floor(q.from / HOUR) * HOUR;
        rTo = Math.ceil(q.to / HOUR) * HOUR;
      }
    } else {
      if (q.from < rFrom) {
        if (q.from >= hotCutoff) exact.push([q.from, rFrom]);
        else rFrom -= HOUR;
      }
      if (rTo < q.to) {
        if (rTo >= hotCutoff) exact.push([rTo, q.to]);
        else rTo += HOUR;
      }
    }

    if (rFrom < rTo) {
      for (const r of this.sql.exec(
        `SELECT ((hour - ${shift}) / ${size}) * ${size} + ${shift} AS bucket, ${key} AS key,
           ${ROLLUP_COLUMNS.map((c) => `SUM(${c}) AS ${c}`).join(", ")}
         FROM rollup_hourly WHERE hour >= ? AND hour < ?
         GROUP BY bucket, key`,
        rFrom,
        rTo,
      )) {
        merged.set(`${r.bucket}|${r.key}`, r);
      }
    }
    for (const [from, to] of exact) this.addObservations(merged, from, to, size, shift, q.groupBy);
    return [...merged.values()].sort((a, b) => Number(a.bucket) - Number(b.bucket));
  }

  /** Adds the rollup contribution of every observation starting in [from, to) to `merged` (bucket|key rows). */
  private addObservations(
    merged: Map<string, Row>,
    from: number,
    to: number,
    size: number,
    shift: number,
    groupBy: RollupQuery["groupBy"],
  ): void {
    for (const o of this.sql.exec(`SELECT ${CONTRIBUTION_COLUMNS} FROM observations WHERE start_ms >= ? AND start_ms < ?`, from, to)) {
      const c = storedContribution(o);
      // Hour and day buckets are whole hours, so bucketing by the span's hour matches the rollups.
      const at = size >= HOUR ? c.hour : Number(o.start_ms);
      const bucket = Math.floor((at - shift) / size) * size + shift;
      const k = groupBy === "model" ? c.model : groupBy === "type" ? c.type : groupBy === "environment" ? c.environment : "";
      const id = `${bucket}|${k}`;
      const acc = merged.get(id) ?? (Object.fromEntries([["bucket", bucket], ["key", k], ...ROLLUP_COLUMNS.map((col) => [col, 0])]) as Row);
      const b = c.buckets;
      const add = [1, c.error, c.generation, b.input, b.output, b.cacheRead, b.cacheWrite, b.reasoning, b.other, c.totalTokens, c.cost];
      ROLLUP_COLUMNS.forEach((col, i) => (acc[col] = Number(acc[col] ?? 0) + (add[i] ?? 0)));
      merged.set(id, acc);
    }
  }

  async dimTop(q: { from: number; to: number; dim: string; limit?: number }): Promise<Row[]> {
    const limit = Math.min(q.limit ?? 50, 500);
    // The dimension rollups are per UTC day. A short range inside the hot window (e.g. "past 5
    // min") is counted exactly from its observations instead of from whole days.
    const hotCutoff = this.completeFrom();
    if (q.to - q.from <= EXACT_DIM_SPAN_MS && q.from >= hotCutoff) {
      const acc = new Map<string, Row>();
      // Skip rows that can't carry this dimension (same rules as contribution()'s dims).
      const only = { user: "user_id != ''", session: "session_id != ''", service: "service_name != ''", name: "type != 'SPAN'" }[q.dim] ?? "1";
      for (const o of this.sql.exec(
        `SELECT ${CONTRIBUTION_COLUMNS} FROM observations WHERE start_ms >= ? AND start_ms < ? AND ${only}`,
        q.from,
        q.to,
      )) {
        const c = storedContribution(o);
        for (const [dim, value] of c.dims) {
          if (dim !== q.dim) continue;
          const r = acc.get(value) ?? { value, observations: 0, generations: 0, errors: 0, total_tokens: 0, cost: 0, first_day: c.day, last_day: c.day };
          r.observations = Number(r.observations) + 1;
          r.generations = Number(r.generations) + c.generation;
          r.errors = Number(r.errors) + c.error;
          r.total_tokens = Number(r.total_tokens) + c.totalTokens;
          r.cost = Number(r.cost) + c.cost;
          r.first_day = Math.min(Number(r.first_day), c.day);
          r.last_day = Math.max(Number(r.last_day), c.day);
          acc.set(value, r);
        }
      }
      return [...acc.values()]
        .sort(
          (a, b) =>
            Number(b.cost) - Number(a.cost) ||
            Number(b.total_tokens) - Number(a.total_tokens) ||
            Number(b.observations) - Number(a.observations),
        )
        .slice(0, limit);
    }
    return this.sql
      .exec(
        `SELECT value, SUM(observations) AS observations, SUM(generations) AS generations, SUM(errors) AS errors,
                SUM(total_tokens) AS total_tokens, SUM(cost) AS cost, MIN(day) AS first_day, MAX(day) AS last_day
         FROM rollup_daily_dim WHERE dim = ? AND day >= ? AND day < ?
         GROUP BY value ORDER BY cost DESC, total_tokens DESC, observations DESC LIMIT ?`,
        q.dim,
        Math.floor(q.from / DAY) * DAY,
        q.to,
        limit,
      )
      .toArray();
  }

  /**
   * Traces that started in [from, to), and how many per trace name.
   */
  async traceNames(q: { from: number; to: number; limit?: number }): Promise<{ total: number; data: TraceNameCount[] }> {
    return countTraceNames((query, ...args) => this.sql.exec(query, ...args).toArray(), { from: q.from, to: q.to, limit: q.limit ?? 10 });
  }

  /** Models with LLM calls but no cost since `from` (no matching price, or $0 prices). */
  async unpricedModels(from: number): Promise<Row[]> {
    return this.sql
      .exec(
        `SELECT model, SUM(generations) AS generations, SUM(total_tokens) AS total_tokens, MAX(hour) AS last_hour
         FROM rollup_hourly WHERE hour >= ? AND model != ''
         GROUP BY model HAVING SUM(generations) > 0 AND SUM(cost) = 0
         ORDER BY generations DESC LIMIT 50`,
        Math.floor(from / HOUR) * HOUR,
      )
      .toArray();
  }

  /**
   * What problem detection needs (see src/watch/problems.ts): errors and warnings grouped by name
   * and message, and per trace name how traces behaved in the window [from, to) and the baseline
   * [baselineFrom, from). Both must fall within the hot window to be complete.
   */
  async signals(q: { from: number; to: number; baselineFrom: number }): Promise<Signals> {
    // A full store keeps fewer days; compare with what is there, not with a period that looks quiet.
    q = { ...q, baselineFrom: Math.min(q.from, Math.max(q.baselineFrom, Number(this.getMeta("moved_through_ms") ?? 0) + 1)) };
    const issueRows = this.sql
      .exec(
        `SELECT level, name, COALESCE(status_message, '') AS message,
                SUM(CASE WHEN start_ms >= ? THEN 1 ELSE 0 END) AS window_count,
                SUM(CASE WHEN start_ms < ? THEN 1 ELSE 0 END) AS baseline_count,
                MIN(start_ms) AS first_ms, MAX(start_ms) AS last_ms,
                MAX(CASE WHEN start_ms >= ? THEN trace_id END) AS sample
         FROM observations
         WHERE level IN ('ERROR', 'WARNING') AND start_ms >= ? AND start_ms < ?
         GROUP BY level, name, message ORDER BY window_count DESC LIMIT 1000`,
        q.from,
        q.from,
        q.from,
        q.baselineFrom,
        q.to,
      )
      .toArray();
    const issues = new Map<string, IssueGroup>();
    for (const r of issueRows) {
      const message = normalizeMessage(String(r.message));
      const key = `${r.level}|${r.name}|${message}`;
      const g = issues.get(key) ?? {
        level: String(r.level) as IssueGroup["level"],
        name: String(r.name),
        message,
        windowCount: 0,
        baselineCount: 0,
        firstSeenMs: Number(r.first_ms),
        lastSeenMs: Number(r.last_ms),
        sampleTraceId: null,
      };
      g.windowCount += Number(r.window_count);
      g.baselineCount += Number(r.baseline_count);
      g.firstSeenMs = Math.min(g.firstSeenMs, Number(r.first_ms));
      g.lastSeenMs = Math.max(g.lastSeenMs, Number(r.last_ms));
      g.sampleTraceId ??= r.sample === null ? null : String(r.sample);
      issues.set(key, g);
    }

    // A trace with no end yet may still be running; only judge empty output on settled traces.
    const settled = Date.now() - 2 * 60_000;
    const traceRows = this.sql
      .exec(
        `SELECT trace_id, COALESCE(name, '(unnamed)') AS name, start_ms, end_ms, error_count, total_cost, total_tokens,
                CASE WHEN output_preview IS NULL OR output_preview = '' THEN 0 ELSE 1 END AS has_output
         FROM traces WHERE start_ms >= ? AND start_ms < ? ORDER BY start_ms DESC LIMIT 50000`,
        q.baselineFrom,
        q.to,
      )
      .toArray();
    type Acc = { durations: number[]; traces: number; withErrors: number; empty: number; cost: number; tokens: number };
    const blank = (): Acc => ({ durations: [], traces: 0, withErrors: 0, empty: 0, cost: 0, tokens: 0 });
    const groups = new Map<
      string,
      { window: Acc; baseline: Acc; slow: { id: string; ms: number } | null; empty: string | null; error: string | null; last: number }
    >();
    for (const r of traceRows) {
      const name = String(r.name);
      const g = groups.get(name) ?? { window: blank(), baseline: blank(), slow: null, empty: null, error: null, last: 0 };
      const start = Number(r.start_ms);
      const inWindow = start >= q.from;
      const acc = inWindow ? g.window : g.baseline;
      const duration = Math.max(0, Number(r.end_ms) - start);
      const id = String(r.trace_id);
      acc.traces += 1;
      acc.durations.push(duration);
      acc.cost += Number(r.total_cost);
      acc.tokens += Number(r.total_tokens);
      if (Number(r.error_count) > 0) {
        acc.withErrors += 1;
        if (inWindow) g.error ??= id;
      }
      if (Number(r.has_output) === 0 && Number(r.end_ms) < settled) {
        acc.empty += 1;
        if (inWindow) g.empty ??= id;
      }
      if (inWindow && (!g.slow || duration > g.slow.ms)) g.slow = { id, ms: duration };
      g.last = Math.max(g.last, start);
      groups.set(name, g);
    }
    const stats = (a: Acc) => ({
      traces: a.traces,
      withErrors: a.withErrors,
      emptyOutputs: a.empty,
      p95DurationMs: p95(a.durations),
      avgCost: a.traces ? a.cost / a.traces : 0,
      avgTokens: a.traces ? a.tokens / a.traces : 0,
    });
    const traces: TraceGroup[] = [...groups.entries()].map(([name, g]) => ({
      name,
      window: stats(g.window),
      baseline: stats(g.baseline),
      sampleSlowTraceId: g.slow?.id ?? null,
      sampleEmptyTraceId: g.empty,
      sampleErrorTraceId: g.error,
      lastSeenMs: g.last || null,
    }));

    const unpricedModels = (await this.unpricedModels(q.from)).map((r) => ({
      model: String(r.model),
      generations: Number(r.generations),
      lastHourMs: Number(r.last_hour),
    }));

    return { windowFrom: q.from, windowTo: q.to, baselineFrom: q.baselineFrom, issues: [...issues.values()], traces, unpricedModels };
  }

  async stats(): Promise<Record<string, number | string | null>> {
    const obs = this.sql.exec(`SELECT COUNT(*) AS n, MIN(start_ms) AS oldest FROM observations`).one();
    const traces = this.sql.exec(`SELECT COUNT(*) AS n FROM traces`).one();
    // Newest activity, for ordering the project list. Both lookups are index seeks (obs_start,
    // rollup_hourly's primary key). Timestamps more than 5 minutes in the future are skipped so a
    // client with a bad clock can't pin a project to the top. Spans leave the store after HOT_DAYS;
    // the hourly rollups don't, so they answer for projects that have been quiet longer than that.
    const ceiling = Date.now() + 5 * 60_000;
    const newestObs = this.sql.exec(`SELECT MAX(start_ms) AS t FROM observations WHERE start_ms <= ?`, ceiling).one().t;
    const newestHour = this.sql.exec(`SELECT MAX(hour) AS t FROM rollup_hourly WHERE hour <= ?`, ceiling).one().t;
    const lastActivityMs = newestObs !== null ? Number(newestObs) : newestHour !== null ? Number(newestHour) : null;
    return {
      projectId: this.getMeta("project_id"),
      observations: Number(obs.n),
      oldestObservationMs: obs.oldest === null ? null : Number(obs.oldest),
      lastActivityMs,
      traces: Number(traces.n),
      databaseBytes: this.ctx.storage.sql.databaseSize,
    };
  }

  /**
   * When the newest spans arrived (not when they started); null once they have expired. Looks at the
   * last few rows only: ingested_ms has no index, and one is too slow to add to a multi-GB table.
   * A few rather than one, because a replayed upload keeps its original arrival time.
   */
  async lastReceivedMs(): Promise<number | null> {
    const t = this.sql.exec(`SELECT MAX(ingested_ms) AS t FROM (SELECT ingested_ms FROM observations ORDER BY rowid DESC LIMIT 20)`).one().t;
    return t === null ? null : Number(t);
  }

  // ---------------------------------------------------------------- maintenance

  /** R2 keys of the uploads that spans came from, a page of spans at a time. */
  async rawKeys(afterRowid: number, limit: number): Promise<{ keys: string[]; next: number | null }> {
    const rows = this.sql.exec(`SELECT rowid AS rid, raw_key FROM observations WHERE rowid > ? ORDER BY rowid LIMIT ?`, afterRowid, limit).toArray();
    const keys = new Set<string>();
    for (const r of rows) if (r.raw_key !== null) keys.add(String(r.raw_key));
    return { keys: [...keys], next: rows.length === limit ? Number(rows[rows.length - 1]!.rid) : null };
  }

  /**
   * Prices calls to `models` that were stored with no price, for when a model's price arrived after
   * its first calls. Only spans still in the store. Calls that already have a cost, sent or calculated, are left alone. Rollups and
   * traces move by exactly the added cost. Safe to repeat.
   */
  async reprice(
    models: string[],
    customModels: ModelPrice[] = [],
  ): Promise<{ candidates: number; repriced: number; stillUnpriced: number; costAdded: number }> {
    const result = { candidates: 0, repriced: 0, stillUnpriced: 0, costAdded: 0 };
    if (models.length === 0) return result;
    let after = 0;
    for (;;) {
      const rows = this.sql
        .exec(
          `SELECT rowid AS rid, trace_id, model_parameters, metadata, ${CONTRIBUTION_COLUMNS} FROM observations
           WHERE rowid > ? AND model IN (${models.map(() => "?").join(",")}) AND cost_source IS NULL AND total_cost = 0
           ORDER BY rowid LIMIT 500`,
          after,
          ...models,
        )
        .toArray();
      if (rows.length === 0) break;
      after = Number(rows[rows.length - 1]!.rid);
      this.ctx.storage.transactionSync(() => {
        for (const r of rows) {
          result.candidates++;
          const priced = calculateCost({
            model: String(r.model),
            usage: parseJson<Record<string, number>>(r.usage, {}),
            providedCost: null,
            modelParameters: parseJson<Record<string, unknown> | null>(r.model_parameters, null),
            metadata: parseJson<Record<string, unknown>>(r.metadata, {}),
            custom: customModels,
          });
          if (priced.source === null) {
            result.stillUnpriced++;
            continue;
          }
          const before = storedContribution(r);
          this.applyContribution(before, -1);
          this.applyContribution({ ...before, cost: priced.total }, 1);
          this.sql.exec(
            `UPDATE observations SET cost = ?, cost_source = ?, pricing_tier = ?, total_cost = ? WHERE rowid = ?`,
            JSON.stringify(priced.cost),
            priced.source,
            priced.tier,
            priced.total,
            Number(r.rid),
          );
          this.sql.exec(`UPDATE traces SET total_cost = total_cost + ? WHERE trace_id = ?`, priced.total, String(r.trace_id));
          result.repriced++;
          result.costAdded += priced.total;
        }
      });
      await pause();
    }
    return result;
  }

  // ---------------------------------------------------------------- moving old traces to R2

  /**
   * MOVE_OLD_TRACES: "all" moves every project's old traces. A list of project ids moves those, and
   * the others only copy: files are written and compared, and nothing is deleted. "copy" does that
   * for all of them. Anything else does nothing.
   */
  private moveMode(): "off" | "copy" | "move" {
    const setting = this.env.MOVE_OLD_TRACES?.trim();
    if (!setting || setting === "off" || !this.env.TRACES || !this.getMeta("project_id")) return "off";
    if (setting === "all" || setting.split(",").some((id) => id.trim() === this.getMeta("project_id"))) return "move";
    return setting === "copy" || setting.includes("prj_") ? "copy" : "off";
  }

  /** Returns true when there is more to do. */
  private async moveOldTraces(deadline: number): Promise<boolean> {
    const mode = this.moveMode();
    if (mode === "off") return false;
    const now = Date.now();
    const cutoff = now - intVar(this.env.HOT_DAYS, 14) * DAY;
    const size = () => this.sql.databaseSize;
    const run: MoveRun = { traces: 0, spans: 0, bytes: 0, failed: 0, firstError: null, reopened: 0, through: 0 };
    const sizeBefore = size();
    const totalsBefore = this.totalsBefore(cutoff);

    let more = await this.moveBefore(cutoff, deadline, mode, run, () => false);
    if (mode === "move" && !more) {
      if (size() > FULL_BYTES) this.setMeta("making_room", "1");
      if (this.getMeta("making_room") === "1") {
        const enough = () => size() <= TARGET_BYTES;
        // The oldest day first, down to the last six hours.
        const steps: number[] = [];
        for (let c = cutoff + DAY; c < now - DAY / 4; c += DAY) steps.push(c);
        for (const c of [...steps, now - DAY / 4]) {
          if (enough() || more) break;
          more = await this.moveBefore(c, deadline, mode, run, enough);
        }
        if (enough()) this.setMeta("making_room", "0");
        else if (!more && size() > FULL_BYTES) {
          await alert(this.env, {
            name: "store_over_limit",
            level: "error",
            message: "a project store stays too large after moving everything that can move; it stops accepting data at 10 GB",
            extra: { project: this.getMeta("project_id"), bytes: size() },
          });
        }
      }
    }

    if (run.traces > 0) {
      await alert(this.env, {
        name: mode === "move" ? "traces_moved" : "traces_copied",
        level: "info",
        message: `${run.traces} traces, ${run.spans} spans`,
        extra: {
          project: this.getMeta("project_id"),
          ...run,
          more,
          storeBytesBefore: sizeBefore,
          storeBytesAfter: size(),
          // Totals of the time before the hot window, which only change if moving changes them.
          totalsBefore,
          totalsAfter: this.totalsBefore(cutoff),
        },
      });
    }
    if (run.failed > 0) throw new Error(`${run.failed} traces could not be moved and stay in the store: ${run.firstError}`);
    return more;
  }

  private totalsBefore(time: number): Row {
    return this.sql
      .exec(`SELECT SUM(observations) AS spans, SUM(total_tokens) AS tokens, SUM(cost) AS cost FROM rollup_hourly WHERE hour < ?`, Math.floor(time / HOUR) * HOUR)
      .one();
  }

  /** Moves the traces that ended before `cutoff`, oldest first. Returns true when out of time. */
  private async moveBefore(cutoff: number, deadline: number, mode: "copy" | "move", run: MoveRun, enough: () => boolean): Promise<boolean> {
    // A copied trace stays, so copying remembers where it got to. A moved one is gone from the scan.
    let after = mode === "copy" ? Number(this.getMeta("copied_through_ms") ?? 0) : 0;
    const seen = new Set<string>();
    for (;;) {
      if (enough()) return false;
      const page = this.sql
        .exec(`SELECT trace_id, start_ms FROM observations WHERE start_ms > ? AND start_ms < ? ORDER BY start_ms LIMIT 1000`, after, cutoff)
        .toArray();
      if (page.length === 0) return false;
      after = Number(page[page.length - 1]!.start_ms);

      const quietSince = Date.now() - QUIET;
      const ids = [...new Set(page.map((r) => String(r.trace_id)))].filter((id) => !seen.has(id));
      let group: string[] = [];
      let groupChars = 0;
      const flush = async () => {
        const moving = group;
        group = [];
        groupChars = 0;
        await Promise.all(
          moving.map(async (id) => {
            try {
              await this.moveTrace(id, mode, run);
            } catch (err) {
              run.failed++;
              run.firstError ??= `${id}: ${errorText(err)}`;
            }
          }),
        );
        // One bad trace must not hold up the rest, but if none works the problem is elsewhere.
        if (run.failed >= 20 && run.failed > run.traces) throw new Error(`moving traces keeps failing: ${run.firstError}`);
      };
      for (const id of ids) {
        seen.add(id);
        const t = this.sql.exec(`SELECT end_ms, updated_ms FROM traces WHERE trace_id = ?`, id).toArray()[0];
        if (!t || Number(t.end_ms) >= cutoff || Number(t.updated_ms) > quietSince) continue;
        const chars = Number(
          this.sql.exec(`SELECT SUM(input_chars + output_chars + 2000) AS n FROM observations WHERE trace_id = ?`, id).one().n,
        );
        if (group.length > 0 && groupChars + chars > MOVE_TOGETHER_CHARS) await flush();
        group.push(id);
        groupChars += chars;
        if (group.length >= MOVE_TOGETHER) await flush();
        if (enough()) break;
        if (Date.now() >= deadline) {
          await flush();
          return true;
        }
      }
      await flush();
      if (mode === "copy") this.setMeta("copied_through_ms", String(after));
      if (Date.now() >= deadline) return true;
      await pause();
    }
  }

  /**
   * Writes a trace to R2, compares what R2 returns, and only then deletes its spans here. The
   * summary row and the totals stay. If the trace changed meanwhile, nothing is deleted and it is
   * tried again in a later round.
   */
  private async moveTrace(traceId: string, mode: "copy" | "move", run: MoveRun): Promise<void> {
    const versions = () => this.sql.exec(`SELECT ${VERSION_COLUMNS} FROM observations WHERE trace_id = ? ORDER BY rowid`, traceId).toArray();
    const summary = () => this.sql.exec(`SELECT * FROM traces WHERE trace_id = ?`, traceId).toArray()[0];
    const trace = summary();
    const rows = versions();
    if (!trace || rows.length === 0) return;

    // The first few of a round are opened before and after, through the same calls the dashboard uses.
    const check = mode === "move" && run.reopened < 3 ? [...new Set([rows[0]!, rows[rows.length >> 1]!, rows[rows.length - 1]!].map((r) => String(r.span_id)))] : [];
    if (check.length > 0) run.reopened++;
    const before = check.length > 0 ? await this.snapshot(traceId, check) : "";

    const prior = trace.file ? await this.readTraceFile(traceId, String(trace.file)) : null;
    const writer = new TraceFileWriter(this.env.TRACES!, this.getMeta("project_id")!, traceId, prior);
    let through = 0;
    for (const v of rows) {
      const row = this.sql.exec(`SELECT * FROM observations WHERE rowid = ?`, Number(v.rid)).toArray()[0];
      if (!row) return; // changed meanwhile
      through = Math.max(through, Number(row.start_ms));
      await writer.add((await this.fullRow(row)) as SpanRow);
    }
    const { file: _f, updated_ms: _u, ...kept } = trace;
    const { file, index } = await writer.finish({ ...kept, ...(prior && this.fullPreviews(trace, prior)) } as SpanRow);
    const written = new Set(index.spans.map((s) => s.span_id));
    if (rows.some((r) => !written.has(String(r.span_id)))) throw new Error("the file does not hold every span");

    if (mode === "move") {
      const moved = this.ctx.storage.transactionSync(() => {
        const now = summary();
        if (!now || now.file !== trace.file || versionOf(versions()) !== versionOf(rows)) return false;
        for (let i = 0; i < rows.length; i += 100) {
          const ids = rows.slice(i, i + 100).map((r) => Number(r.rid));
          const marks = ids.map(() => "?").join(",");
          this.sql.exec(`INSERT OR IGNORE INTO vector_deletes (span_id) SELECT span_id FROM observations WHERE embedded = 1 AND rowid IN (${marks})`, ...ids);
          this.sql.exec(`DELETE FROM obs_fts WHERE rowid IN (${marks})`, ...ids);
          this.sql.exec(`DELETE FROM observations WHERE rowid IN (${marks})`, ...ids);
        }
        this.sql.exec(
          `UPDATE traces SET file = ?, input_preview = ?, output_preview = ? WHERE trace_id = ?`,
          file,
          shortPreview((now.input_preview as string | null) ?? null),
          shortPreview((now.output_preview as string | null) ?? null),
          traceId,
        );
        if (through > Number(this.getMeta("moved_through_ms") ?? 0)) this.setMeta("moved_through_ms", String(through));
        return true;
      });
      if (!moved) return;
      if (check.length > 0 && (await this.snapshot(traceId, check)) !== before) {
        await alert(this.env, {
          name: "moved_trace_differs",
          level: "error",
          message: "a trace opened from long-term storage does not look as it did before it was moved",
          extra: { project: this.getMeta("project_id"), trace: traceId, file },
        });
      }
    }
    run.traces++;
    run.spans += rows.length;
    run.bytes += writer.bytes;
    run.through = Math.max(run.through, through);
  }

  /** What the dashboard gets for a trace and some of its spans, in a form that can be compared. */
  private async snapshot(traceId: string, spanIds: string[]): Promise<string> {
    const { trace, observations } = await this.getTrace(traceId);
    const { file: _f, ...summary } = trace ?? {};
    const spans = [];
    for (const id of spanIds) spans.push(await this.getObservation(id, traceId));
    const sorted = (r: Row | null) => r && Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1));
    const byId = [...observations].sort((a, b) => (String(a.span_id) < String(b.span_id) ? -1 : 1));
    return JSON.stringify([sorted(summary), byId.map(sorted), spans.map(sorted)]);
  }

  /** Removes the search vectors of deleted spans. Returns true when some are left. */
  private async deleteVectors(deadline: number): Promise<boolean> {
    const projectId = this.getMeta("project_id");
    if (!this.env.VECTORS || !projectId) return false;
    for (;;) {
      const ids = this.sql.exec(`SELECT span_id FROM vector_deletes LIMIT ${VECTOR_DELETE_BATCH}`).toArray().map((r) => String(r.span_id));
      if (ids.length === 0) return false;
      await this.env.VECTORS.deleteByIds(ids.map((id) => `${projectId}:${id}`));
      this.sql.exec(`DELETE FROM vector_deletes WHERE span_id IN (${ids.map(() => "?").join(",")})`, ...ids);
      if (Date.now() >= deadline) return true;
    }
  }

  /**
   * Moves old traces to R2, then removes their search vectors. The steps are independent: one that
   * fails raises an alert and is tried again later, and the others still run. The alarm itself never
   * throws, because Cloudflare stops an alarm that keeps failing.
   */
  async alarm(): Promise<void> {
    let next = MOVE_EVERY;
    const step = async (name: string, run: (deadline: number) => Promise<boolean>) => {
      try {
        if (await run(Date.now() + ALARM_BUDGET)) next = Math.min(next, 1_000);
      } catch (err) {
        next = Math.min(next, 15 * 60_000);
        await alert(this.env, { name: `${name}_failed`, message: errorText(err), extra: { project: this.getMeta("project_id") } });
      }
    };
    if (Date.now() >= Number(this.getMeta("move_due_ms") ?? 0)) {
      await step("trace_move", async (d) => {
        const more = await this.moveOldTraces(d);
        if (!more) this.setMeta("move_due_ms", String(Date.now() + MOVE_EVERY));
        return more;
      });
      await step("vector_cleanup", (d) => this.deleteVectors(d));
    }
    // An upload that arrived meanwhile may have set an earlier alarm; keep it.
    await this.alarmWithin(next);
  }
}

/** Lets waiting requests run between chunks of synchronous SQL. */
function pause(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function emptyObservation(projectId: string, spanId: string, traceId: string, now: number): Observation {
  return {
    projectId,
    traceId,
    spanId,
    parentSpanId: null,
    name: "unnamed",
    type: "SPAN",
    startTime: now,
    endTime: null,
    completionStartTime: null,
    environment: "default",
    release: null,
    version: null,
    traceName: null,
    userId: null,
    sessionId: null,
    tags: [],
    level: "DEFAULT",
    statusMessage: null,
    model: null,
    modelParameters: null,
    usage: {},
    cost: {},
    costSource: null,
    pricingTier: null,
    totalTokens: 0,
    totalCost: 0,
    input: null,
    output: null,
    traceInput: null,
    traceOutput: null,
    metadata: {},
    serviceName: null,
    scopeName: null,
    sdkName: null,
    isRoot: true,
    rawKey: "langfuse-batch",
    ingestedAt: now,
  };
}

function rowToObservation(projectId: string, r: Row): Observation {
  const s = (v: SqlStorageValue | undefined) => (v === null || v === undefined ? null : String(v));
  return {
    projectId,
    traceId: String(r.trace_id),
    spanId: String(r.span_id),
    parentSpanId: s(r.parent_span_id),
    name: String(r.name),
    type: String(r.type) as ObservationType,
    startTime: Number(r.start_ms),
    endTime: r.end_ms === null ? null : Number(r.end_ms),
    completionStartTime: r.completion_start_ms === null ? null : Number(r.completion_start_ms),
    environment: String(r.environment),
    release: s(r.release),
    version: s(r.version),
    traceName: s(r.trace_name),
    userId: s(r.user_id),
    sessionId: s(r.session_id),
    tags: parseJson<string[]>(r.tags, []),
    level: String(r.level) as Level,
    statusMessage: s(r.status_message),
    model: s(r.model),
    modelParameters: parseJson<Record<string, unknown> | null>(r.model_parameters, null),
    usage: parseJson<Record<string, number>>(r.usage, {}),
    cost: parseJson<Record<string, number>>(r.cost, {}),
    costSource: (s(r.cost_source) as Observation["costSource"]) ?? null,
    pricingTier: s(r.pricing_tier),
    totalTokens: Number(r.total_tokens),
    totalCost: Number(r.total_cost),
    input: s(r.input),
    output: s(r.output),
    traceInput: null,
    traceOutput: null,
    metadata: parseJson<Record<string, unknown>>(r.metadata, {}),
    serviceName: s(r.service_name),
    scopeName: s(r.scope_name),
    sdkName: s(r.sdk_name),
    isRoot: Number(r.is_root) === 1,
    rawKey: s(r.raw_key) ?? "langfuse-batch",
    ingestedAt: Number(r.ingested_ms),
  };
}
