/** Dashboard API (admin-only) and the small public surface Langfuse SDKs call. */
import { Hono } from "hono";
import {
  authenticateProject,
  checkPassword,
  clearSession,
  createSession,
  forgetKey,
  randomToken,
  requireAdmin,
  sha256Hex,
} from "../auth";
import type { Env } from "../env";
import { effectiveBucket, isSubHour, parseBucket } from "../store/buckets";
import { semanticSearch, semanticSearchOn } from "../search/vectors";
import { forgetCustomModels } from "../pricing/custom";
import { defaultPattern, expandPrices, validatePattern, type SimplePrices } from "../pricing/simple";
import { syncAnthropicUsage } from "../sync/anthropic";
import type { IngestMessage } from "../types";
import { errorText } from "../alert";
import { UNREADABLE } from "../store/trace-files";
import { mergeTraceNames, type TraceNameCount } from "../store/trace-names";

type App = { Bindings: Env };
type Row = Record<string, unknown>;

const DAY = 86_400_000;

function store(env: Env, projectId: string) {
  return env.PROJECT.get(env.PROJECT.idFromName(projectId));
}

/** DO RPC results are structurally typed; treat rows as plain records. */
async function rows(p: Promise<unknown>): Promise<Row[]> {
  return (await p) as Row[];
}

interface ProjectRow {
  id: string;
  name: string;
  created_at: number;
  /** Set while the project is retired: hidden by default, otherwise working as before. */
  retired_at: number | null;
}

/** Every project, retired ones included. */
async function listProjects(env: Env): Promise<ProjectRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, name, created_at, retired_at FROM projects ORDER BY name COLLATE NOCASE, name`,
  ).all<ProjectRow>();
  return results;
}

/**
 * The projects a view covers: the one asked for (retired or not), or all of them. Retired projects
 * are left out of "all" unless includeRetired=true; `retiredExcluded` says how many were, so a
 * smaller total can't pass for the full one.
 */
async function projectsInView(
  env: Env,
  q: Record<string, string | undefined>,
): Promise<{ projects: ProjectRow[]; retiredExcluded: number; excludedIds: string[] }> {
  const all = await listProjects(env);
  if (q.projectId) return { projects: all.filter((p) => p.id === q.projectId), retiredExcluded: 0, excludedIds: [] };
  if (q.includeRetired === "true") return { projects: all, retiredExcluded: 0, excludedIds: [] };
  const excludedIds = all.filter((p) => p.retired_at).map((p) => p.id);
  return { projects: all.filter((p) => !p.retired_at), retiredExcluded: excludedIds.length, excludedIds };
}

/**
 * Project list order: most recent activity first; projects with no activity after those, newest
 * created first; ties by name, ignoring case.
 */
export function orderProjects<T extends { name: string; created_at: number; last_activity_ms: number | null }>(
  projects: T[],
): T[] {
  return [...projects].sort(
    (a, b) =>
      (b.last_activity_ms ?? -Infinity) - (a.last_activity_ms ?? -Infinity) ||
      (a.last_activity_ms === null && b.last_activity_ms === null ? b.created_at - a.created_at : 0) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
}

function range(q: Record<string, string | undefined>, defaultDays = 7): { from: number; to: number } {
  const to = q.to ? Number(q.to) : Date.now();
  const from = q.from ? Number(q.from) : to - defaultDays * DAY;
  return { from, to };
}

function newKeys(): { publicKey: string; secretKey: string } {
  return { publicKey: `pk-lf-${randomToken(16)}`, secretKey: `sk-lf-${randomToken(24)}` };
}

const NUMERIC_ROLLUP_FIELDS = [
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

export const api = new Hono<App>();

// ------------------------------------------------------------------ public (SDK compatibility)

api.get("/api/public/health", (c) => c.json({ status: "OK", version: "beetrace-0.2.0" }));

api.get("/api/public/projects", async (c) => {
  const projectId = await authenticateProject(c.env, c.req.header("authorization"));
  if (!projectId) return c.json({ message: "Invalid credentials" }, 401);
  const row = await c.env.DB.prepare(`SELECT id, name FROM projects WHERE id = ?`).bind(projectId).first<Row>();
  return c.json({ data: row ? [{ id: row.id, name: row.name, metadata: {} }] : [] });
});

/**
 * Langfuse-style trace list for the key's own project, so clients can check what arrived
 * (scripts/claude-code/beetrace_reconcile.py compares it with Claude Code transcripts).
 * Filters: sessionId, userId, name, fromTimestamp/toTimestamp (ISO). Newest first, at most 500.
 */
api.get("/api/public/traces", async (c) => {
  const projectId = await authenticateProject(c.env, c.req.header("authorization"));
  if (!projectId) return c.json({ message: "Invalid credentials" }, 401);
  const q = c.req.query();
  const time = (v: string | undefined) => {
    if (!v) return undefined;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : NaN;
  };
  const from = time(q.fromTimestamp);
  const to = time(q.toTimestamp);
  if (Number.isNaN(from) || Number.isNaN(to)) return c.json({ message: "fromTimestamp/toTimestamp must be ISO 8601" }, 400);
  const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
  const data = await rows(
    store(c.env, projectId).listTraces({ from, to, limit, sessionId: q.sessionId, userId: q.userId, name: q.name }),
  );
  return c.json({
    data: data.map((t) => ({
      id: t.trace_id,
      name: t.name,
      timestamp: new Date(Number(t.start_ms)).toISOString(),
      sessionId: t.session_id,
      userId: t.user_id,
      environment: t.environment,
      totalTokens: Number(t.total_tokens),
      totalCost: Number(t.total_cost),
      observationCount: Number(t.observation_count),
      generationCount: Number(t.generation_count),
      errorCount: Number(t.error_count),
    })),
    meta: { limit, count: data.length },
  });
});

// ------------------------------------------------------------------ auth

api.post("/api/auth/login", async (c) => {
  const body = await c.req.json<{ password?: string }>().catch(() => ({}) as { password?: string });
  if (!c.env.ADMIN_PASSWORD) return c.json({ error: "ADMIN_PASSWORD is not configured" }, 503);
  if (!body.password || !checkPassword(c.env, body.password)) return c.json({ error: "wrong password" }, 401);
  await createSession(c);
  return c.json({ ok: true });
});

api.post("/api/auth/logout", (c) => {
  clearSession(c);
  return c.json({ ok: true });
});

api.use("/api/*", async (c, next) => {
  const path = c.req.path;
  if (path.startsWith("/api/public/") || path.startsWith("/api/auth/login") || path === "/api/health") return next();
  return requireAdmin(c, next);
});

api.get("/api/health", (c) => c.json({ ok: true }));
api.get("/api/auth/me", (c) => c.json({ ok: true }));

// ------------------------------------------------------------------ projects & keys

api.get("/api/projects", async (c) => {
  const projects = await listProjects(c.env);
  const { results: keys } = await c.env.DB.prepare(
    `SELECT public_key, project_id, hash_scheme, note, created_at, last_used_at FROM api_keys ORDER BY created_at`,
  ).all<Row>();
  const stats = await Promise.all(
    projects.map((p) =>
      store(c.env, p.id)
        .stats()
        .catch(() => null),
    ),
  );
  const received = await Promise.all(
    projects.map((p) =>
      p.retired_at
        ? store(c.env, p.id)
            .lastReceivedMs()
            .catch(() => null)
        : null,
    ),
  );
  const data = projects.map((p, i) => {
    const last = (stats[i] as { lastActivityMs?: unknown } | null)?.lastActivityMs;
    const lastActivity = typeof last === "number" ? last : null;
    // Arrival time of the newest spans; once those have expired, the time of the last activity.
    const newest = Math.max(received[i] ?? 0, lastActivity ?? 0);
    return {
      ...p,
      retired_at: p.retired_at ?? null,
      last_activity_ms: lastActivity,
      received_after_retired_ms: p.retired_at && newest > p.retired_at ? newest : null,
      keys: keys.filter((k) => k.project_id === p.id),
      stats: stats[i],
    };
  });
  return c.json({ data: orderProjects(data), semanticSearch: semanticSearchOn(c.env) });
});

api.post("/api/projects", async (c) => {
  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  const name = body.name?.trim();
  if (!name) return c.json({ error: "name is required" }, 400);
  const id = `prj_${randomToken(8)}`;
  const now = Date.now();
  const keys = newKeys();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)`).bind(id, name, now),
    c.env.DB.prepare(
      `INSERT INTO api_keys (public_key, project_id, secret_hash, hash_scheme, created_at) VALUES (?, ?, ?, 'sha256', ?)`,
    ).bind(keys.publicKey, id, await sha256Hex(keys.secretKey), now),
  ]);
  return c.json({ project: { id, name, created_at: now }, ...keys }, 201);
});

api.patch("/api/projects/:id", async (c) => {
  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  if (!body.name?.trim()) return c.json({ error: "name is required" }, 400);
  await c.env.DB.prepare(`UPDATE projects SET name = ? WHERE id = ?`).bind(body.name.trim(), c.req.param("id")).run();
  return c.json({ ok: true });
});

/**
 * Retiring hides a project from the dashboard's lists and all-project views, nothing else: keys,
 * ingest, stored data and upkeep go on as before. Retiring twice keeps the first date.
 */
api.post("/api/projects/:id/retire", async (c) => {
  const row = await c.env.DB.prepare(`UPDATE projects SET retired_at = COALESCE(retired_at, ?) WHERE id = ? RETURNING retired_at`)
    .bind(Date.now(), c.req.param("id"))
    .first<{ retired_at: number }>();
  if (!row) return c.json({ error: "project not found" }, 404);
  return c.json({ ok: true, retired_at: row.retired_at });
});

api.post("/api/projects/:id/restore", async (c) => {
  const row = await c.env.DB.prepare(`UPDATE projects SET retired_at = NULL WHERE id = ? RETURNING id`).bind(c.req.param("id")).first();
  if (!row) return c.json({ error: "project not found" }, 404);
  return c.json({ ok: true, retired_at: null });
});

api.post("/api/projects/:id/keys", async (c) => {
  const id = c.req.param("id");
  const exists = await c.env.DB.prepare(`SELECT 1 FROM projects WHERE id = ?`).bind(id).first();
  if (!exists) return c.json({ error: "project not found" }, 404);
  const keys = newKeys();
  await c.env.DB.prepare(
    `INSERT INTO api_keys (public_key, project_id, secret_hash, hash_scheme, created_at) VALUES (?, ?, ?, 'sha256', ?)`,
  )
    .bind(keys.publicKey, id, await sha256Hex(keys.secretKey), Date.now())
    .run();
  return c.json(keys, 201);
});

/** Import an existing Langfuse key (public key + fast hashed secret) so clients only need a new base URL. */
api.post("/api/projects/:id/import-langfuse-key", async (c) => {
  const id = c.req.param("id");
  const body = await c.req
    .json<{ publicKey?: string; fastHashedSecretKey?: string; note?: string }>()
    .catch(() => ({}) as Record<string, string>);
  if (!body.publicKey || !body.fastHashedSecretKey) return c.json({ error: "publicKey and fastHashedSecretKey are required" }, 400);
  await c.env.DB.prepare(
    `INSERT OR REPLACE INTO api_keys (public_key, project_id, secret_hash, hash_scheme, note, created_at)
     VALUES (?, ?, ?, 'langfuse', ?, ?)`,
  )
    .bind(body.publicKey, id, body.fastHashedSecretKey, body.note ?? "imported from Langfuse", Date.now())
    .run();
  forgetKey(body.publicKey);
  return c.json({ ok: true, needsSalt: !c.env.LANGFUSE_SALT });
});

api.delete("/api/projects/:id/keys/:publicKey", async (c) => {
  const publicKey = c.req.param("publicKey");
  await c.env.DB.prepare(`DELETE FROM api_keys WHERE public_key = ? AND project_id = ?`)
    .bind(publicKey, c.req.param("id"))
    .run();
  forgetKey(publicKey);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ custom model prices

api.get("/api/projects/:id/models", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, project_id, model_name, match_pattern, tiers, source, created_at FROM model_prices
     WHERE project_id = ? OR project_id IS NULL ORDER BY model_name`,
  )
    .bind(c.req.param("id"))
    .all<Row>();
  return c.json({ data: results.map((r) => ({ ...r, tiers: JSON.parse(String(r.tiers)) })) });
});

interface ModelPriceBody {
  modelName?: string;
  matchPattern?: string;
  /** USD per token for input / output / cache_read / cache_write. */
  prices?: SimplePrices;
  /** Extra usage-type prices, USD per unit, kept as given (e.g. web_search_requests). */
  extraPrices?: Record<string, number>;
}

type TierJson = { name: string; isDefault: boolean; priority: number; conditions: unknown[]; prices: Record<string, number> };

function parseModelBody(body: ModelPriceBody): { error: string } | { name: string; pattern: string; prices: Record<string, number> } {
  const name = body.modelName?.trim();
  if (!name) return { error: "Model name is required." };
  const pattern = body.matchPattern?.trim() || defaultPattern(name);
  const patternError = validatePattern(pattern);
  if (patternError) return { error: `Match pattern is not a valid regular expression: ${patternError}` };
  const simple: SimplePrices = {};
  for (const [k, v] of Object.entries(body.prices ?? {})) {
    if (v === null || v === undefined || (v as unknown) === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return { error: `Price for ${k} must be a non-negative number.` };
    simple[k as keyof SimplePrices] = n;
  }
  const prices = expandPrices(simple, body.extraPrices ?? {});
  if (Object.keys(prices).length === 0) return { error: "Set at least one price." };
  return { name, pattern, prices };
}

api.post("/api/projects/:id/models", async (c) => {
  const parsed = parseModelBody(await c.req.json<ModelPriceBody>().catch(() => ({})));
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const tiers: TierJson[] = [{ name: "Standard", isDefault: true, priority: 0, conditions: [], prices: parsed.prices }];
  const id = `mdl_${randomToken(8)}`;
  await c.env.DB.prepare(
    `INSERT INTO model_prices (id, project_id, model_name, match_pattern, tiers, source, created_at) VALUES (?, ?, ?, ?, ?, 'manual', ?)`,
  )
    .bind(id, c.req.param("id"), parsed.name, parsed.pattern, JSON.stringify(tiers), Date.now())
    .run();
  forgetCustomModels(c.req.param("id"));
  return c.json({ id }, 201);
});

/** Updates name, pattern and the default tier's prices; other tiers (e.g. imported fast mode) are kept. */
api.put("/api/projects/:id/models/:modelId", async (c) => {
  const row = await c.env.DB.prepare(`SELECT tiers FROM model_prices WHERE id = ? AND project_id = ?`)
    .bind(c.req.param("modelId"), c.req.param("id"))
    .first<{ tiers: string }>();
  if (!row) return c.json({ error: "model price not found" }, 404);
  const parsed = parseModelBody(await c.req.json<ModelPriceBody>().catch(() => ({})));
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const tiers = JSON.parse(row.tiers) as TierJson[];
  const def = tiers.find((t) => t.isDefault);
  if (def) def.prices = parsed.prices;
  else tiers.unshift({ name: "Standard", isDefault: true, priority: 0, conditions: [], prices: parsed.prices });
  await c.env.DB.prepare(`UPDATE model_prices SET model_name = ?, match_pattern = ?, tiers = ?, source = 'manual' WHERE id = ?`)
    .bind(parsed.name, parsed.pattern, JSON.stringify(tiers), c.req.param("modelId"))
    .run();
  forgetCustomModels(c.req.param("id"));
  return c.json({ ok: true });
});

/** Models this project called recently that ended up with no cost. */
api.get("/api/projects/:id/unpriced-models", async (c) => {
  const days = Math.min(Number(c.req.query("days") ?? 30) || 30, 365);
  const result = await rows(store(c.env, c.req.param("id")).unpricedModels(Date.now() - days * DAY));
  return c.json({ days, data: result });
});

api.delete("/api/projects/:id/models/:modelId", async (c) => {
  await c.env.DB.prepare(`DELETE FROM model_prices WHERE id = ? AND project_id = ?`)
    .bind(c.req.param("modelId"), c.req.param("id"))
    .run();
  forgetCustomModels(c.req.param("id"));
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ maintenance

/** Uploads that failed every retry and are not in the store. */
api.get("/api/dead-letters", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT key, project_id, status, error, first_seen, updated_at FROM dead_letters
     WHERE status IN ('open', 'replaying') ORDER BY updated_at DESC LIMIT 200`,
  ).all<Row>();
  return c.json({ data: results });
});

/** Queues lost uploads again: one ({ key }) or all of them ({ all: true }). */
api.post("/api/dead-letters/replay", async (c) => {
  const body = await c.req.json<{ key?: string; all?: boolean }>().catch(() => ({}) as { key?: string; all?: boolean });
  if (!body.key && body.all !== true) return c.json({ error: "key or all: true is required" }, 400);
  const { results } = await (
    body.key
      ? c.env.DB.prepare(`SELECT key, message FROM dead_letters WHERE key = ?`).bind(body.key)
      : c.env.DB.prepare(`SELECT key, message FROM dead_letters WHERE status = 'open' LIMIT 200`)
  ).all<{ key: string; message: string }>();
  for (const r of results) {
    await c.env.INGEST_QUEUE.send({ ...(JSON.parse(r.message) as IngestMessage), replay: true }, { contentType: "json" });
    await c.env.DB.prepare(`UPDATE dead_letters SET status = 'replaying', updated_at = ? WHERE key = ?`).bind(Date.now(), r.key).run();
  }
  return c.json({ queued: results.length }, results.length ? 202 : 404);
});

/** Closes a lost upload without replaying it. */
api.post("/api/dead-letters/dismiss", async (c) => {
  const body = await c.req.json<{ key?: string }>().catch(() => ({}) as { key?: string });
  if (!body.key) return c.json({ error: "key is required" }, 400);
  await c.env.DB.prepare(`UPDATE dead_letters SET status = 'dismissed', updated_at = ? WHERE key = ?`).bind(Date.now(), body.key).run();
  return c.json({ ok: true });
});

/** Prices calls to these models that were stored at $0 because the model had no price yet. */
api.post("/api/projects/:id/reprice", async (c) => {
  const body = await c.req.json<{ models?: unknown }>().catch(() => ({}) as { models?: unknown });
  const models = Array.isArray(body.models) ? body.models.filter((m): m is string => typeof m === "string" && m !== "") : [];
  if (models.length === 0 || models.length > 50) return c.json({ error: "models must list 1 to 50 model names" }, 400);
  await c.env.INGEST_QUEUE.send({ kind: "reprice", projectId: c.req.param("id"), models }, { contentType: "json" });
  return c.json({ queued: true }, 202);
});

/** Queues again the uploads received in [from, to) that left no spans in the store. */
api.post("/api/projects/:id/reconcile", async (c) => {
  const body = await c.req.json<{ from?: number; to?: number; dryRun?: boolean }>().catch(() => ({}) as { from?: number; to?: number; dryRun?: boolean });
  const from = Number(body.from);
  const to = Number(body.to ?? Date.now());
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return c.json({ error: "from and to must be epoch milliseconds" }, 400);
  await c.env.INGEST_QUEUE.send({ kind: "reconcile", projectId: c.req.param("id"), from, to, dryRun: body.dryRun === true }, { contentType: "json" });
  return c.json({ queued: true }, 202);
});

// ------------------------------------------------------------------ analytics

api.get("/api/overview", async (c) => {
  const q = c.req.query();
  const { from, to } = range(q);
  const groupBy = q.groupBy === "project" ? "project" : (q.groupBy as "model" | "type" | "environment" | undefined) ?? null;
  const { projects, retiredExcluded } = await projectsInView(c.env, q);
  // Sub-hour buckets are read from the spans in the stores; a full store keeps fewer days of them.
  const requested = parseBucket(q.bucket);
  const spansFrom = isSubHour(requested) ? Math.max(0, ...(await Promise.all(projects.map(async (p) => store(c.env, p.id).completeFrom())))) : 0;
  const bucket = effectiveBucket(requested, from, to, spansFrom);
  const perProject = await Promise.all(
    projects.map(async (p) => {
      const result = await rows(
        store(c.env, p.id).rollups({
          from,
          to,
          bucket,
          groupBy: groupBy === "project" ? null : groupBy,
          tzOffsetMin: Number(q.tz ?? 0) || 0,
        }),
      );
      return result.map((r): Row => ({ ...r, key: groupBy === "project" ? p.id : r.key }));
    }),
  );
  const merged = new Map<string, Row>();
  for (const row of perProject.flat()) {
    const id = `${row.bucket}|${row.key}`;
    const acc: Row = merged.get(id) ?? { bucket: row.bucket, key: row.key };
    for (const f of NUMERIC_ROLLUP_FIELDS) acc[f] = Number(acc[f] ?? 0) + Number(row[f] ?? 0);
    merged.set(id, acc);
  }
  const series = [...merged.values()].sort((a, b) => Number(a.bucket) - Number(b.bucket));
  const totals: Row = {};
  for (const f of NUMERIC_ROLLUP_FIELDS) totals[f] = series.reduce((s, r) => s + Number(r[f] ?? 0), 0);
  return c.json({
    from,
    to,
    bucket,
    groupBy,
    projects: projects.map((p) => ({ id: p.id, name: p.name })),
    retiredExcluded,
    totals,
    series,
  });
});

api.get("/api/top", async (c) => {
  const q = c.req.query();
  const { from, to } = range(q);
  const dim = ["user", "session", "service", "name"].includes(q.dim ?? "") ? q.dim! : "user";
  const limit = Math.min(Number(q.limit ?? 50) || 50, 200);
  const { projects, retiredExcluded } = await projectsInView(c.env, q);
  const perProject = await Promise.all(projects.map((p) => rows(store(c.env, p.id).dimTop({ from, to, dim, limit }))));
  const merged = new Map<string, Row>();
  for (const row of perProject.flat()) {
    const acc: Row = merged.get(String(row.value)) ?? { value: row.value };
    for (const f of ["observations", "generations", "errors", "total_tokens", "cost"]) {
      acc[f] = Number(acc[f] ?? 0) + Number(row[f] ?? 0);
    }
    acc.first_day = Math.min(Number(acc.first_day ?? Infinity), Number(row.first_day));
    acc.last_day = Math.max(Number(acc.last_day ?? 0), Number(row.last_day));
    merged.set(String(row.value), acc);
  }
  const data = [...merged.values()]
    .sort((a, b) => Number(b.cost) - Number(a.cost) || Number(b.total_tokens) - Number(a.total_tokens))
    .slice(0, limit);
  return c.json({ dim, from, to, retiredExcluded, data });
});

/** Traces started in the range, and the most common trace names. */
api.get("/api/trace-names", async (c) => {
  const q = c.req.query();
  const { from, to } = range(q);
  const limit = Math.min(Math.max(Number(q.limit ?? 10) || 10, 1), 100);
  const { projects, retiredExcluded } = await projectsInView(c.env, q);
  // Across several projects, ask each for more names so the merged top list is right.
  const perProjectLimit = projects.length > 1 ? Math.max(limit, 100) : limit;
  const parts = await Promise.all(
    projects.map(
      async (p) =>
        (await store(c.env, p.id).traceNames({ from, to, limit: perProjectLimit })) as { total: number; data: TraceNameCount[] },
    ),
  );
  return c.json({ from, to, retiredExcluded, ...mergeTraceNames(parts, limit) });
});

api.get("/api/traces", async (c) => {
  const q = c.req.query();
  const limit = Math.min(Number(q.limit ?? 50) || 50, 200);
  const query = {
    from: q.from ? Number(q.from) : undefined,
    to: q.to ? Number(q.to) : undefined,
    before: q.before ? Number(q.before) : undefined,
    limit,
    userId: q.userId,
    sessionId: q.sessionId,
    name: q.name,
    environment: q.environment,
    errorsOnly: q.errorsOnly === "true",
  };
  const { projects, retiredExcluded } = await projectsInView(c.env, q);
  const perProject = await Promise.all(
    projects.map(async (p) => (await rows(store(c.env, p.id).listTraces(query))).map((t): Row => ({ ...t, project_id: p.id }))),
  );
  const data = perProject
    .flat()
    .sort((a, b) => Number(b.start_ms) - Number(a.start_ms))
    .slice(0, limit);
  const nextBefore = data.length === limit ? Number(data[data.length - 1]!.start_ms) : null;
  return c.json({ data, nextBefore, retiredExcluded });
});

api.get("/api/projects/:id/traces/:traceId", async (c) => {
  const result = await store(c.env, c.req.param("id")).getTrace(c.req.param("traceId"));
  if (!result.trace && result.observations.length === 0) return c.json({ error: "trace not found" }, 404);
  return c.json(result);
});

api.get("/api/projects/:id/observations/:spanId", async (c) => {
  // Spans of old traces are in R2 and only found with their trace id.
  const traceId = c.req.query("traceId");
  let row: Row | null;
  try {
    row = (await store(c.env, c.req.param("id")).getObservation(c.req.param("spanId"), traceId)) as Row | null;
  } catch (err) {
    const message = errorText(err);
    if (!message.includes(UNREADABLE)) throw err;
    return c.json({ error: message.slice(message.indexOf(UNREADABLE)) }, 502);
  }
  if (!row) return c.json({ error: traceId ? "observation not found" : "observation not found (for an old trace, add ?traceId=)" }, 404);
  return c.json(row);
});

api.get("/api/search", async (c) => {
  const q = c.req.query();
  const text = (q.q ?? "").trim();
  if (!text) return c.json({ data: [] });
  const mode = q.mode === "semantic" ? "semantic" : "keyword";
  const { projects, retiredExcluded, excludedIds } = await projectsInView(c.env, q);

  if (mode === "keyword") {
    const perProject = await Promise.all(
      projects.map(async (p) => (await rows(store(c.env, p.id).search(text, 50))).map((r): Row => ({ ...r, project_id: p.id }))),
    );
    const data = perProject
      .flat()
      .sort((a, b) => Number(b.start_ms) - Number(a.start_ms))
      .slice(0, 100);
    return c.json({ mode, retiredExcluded, data });
  }

  if (!semanticSearchOn(c.env)) return c.json({ mode, data: [], error: "Semantic search is turned off. Use keyword search." });
  const hits = await semanticSearch(c.env, text, { projectId: q.projectId, excludeProjectIds: excludedIds, topK: 30 });
  const byProject = new Map<string, string[]>();
  for (const h of hits) byProject.set(h.projectId, [...(byProject.get(h.projectId) ?? []), h.spanId]);
  const hydrated = (
    await Promise.all(
      [...byProject.entries()].map(async ([projectId, ids]) =>
        (await rows(store(c.env, projectId).getObservationsLight(ids))).map((r): Row => ({ ...r, project_id: projectId })),
      ),
    )
  ).flat();
  const score = new Map(hits.map((h) => [`${h.projectId}:${h.spanId}`, h.score]));
  const data = hydrated
    .map((r) => ({ ...r, score: score.get(`${r.project_id}:${r.span_id}`) ?? 0 }))
    .sort((a, b) => b.score - a.score);
  return c.json({ mode, retiredExcluded, data });
});

// ------------------------------------------------------------------ Anthropic org usage

api.get("/api/anthropic/status", async (c) => {
  const state = await c.env.DB.prepare(`SELECT value, updated_at FROM sync_state WHERE key = 'anthropic_usage'`).first<Row>();
  return c.json({ configured: Boolean(c.env.ANTHROPIC_ADMIN_KEY), lastSync: state ?? null });
});

api.post("/api/anthropic/sync", async (c) => {
  if (!c.env.ANTHROPIC_ADMIN_KEY) return c.json({ error: "ANTHROPIC_ADMIN_KEY is not configured" }, 400);
  return c.json(await syncAnthropicUsage(c.env));
});

api.get("/api/anthropic/usage", async (c) => {
  const q = c.req.query();
  const { from, to } = range(q, 30);
  const allowed = ["model", "product", "actor", "api_key_id", "workspace_id"];
  const groupBy = allowed.includes(q.groupBy ?? "") ? q.groupBy! : "model";
  const day = q.bucket === "hour" ? "bucket_start" : "substr(bucket_start, 1, 10)";
  const fromIso = new Date(from).toISOString();
  const toIso = new Date(to).toISOString();
  const usage = await c.env.DB.prepare(
    `SELECT ${day} AS bucket, ${groupBy} AS key,
       SUM(uncached_input_tokens) AS input_tokens, SUM(cache_read_input_tokens) AS cache_read_tokens,
       SUM(cache_creation_5m_tokens + cache_creation_1h_tokens) AS cache_write_tokens,
       SUM(output_tokens) AS output_tokens, SUM(total_tokens) AS total_tokens, SUM(requests) AS requests
     FROM anthropic_usage WHERE bucket_start >= ? AND bucket_start < ?
     GROUP BY bucket, key ORDER BY bucket`,
  )
    .bind(fromIso, toIso)
    .all<Row>();
  const cost = await c.env.DB.prepare(
    `SELECT ${day} AS bucket, ${groupBy} AS key, SUM(amount_usd) AS cost, SUM(list_amount_usd) AS list_cost
     FROM anthropic_cost WHERE bucket_start >= ? AND bucket_start < ?
     GROUP BY bucket, key ORDER BY bucket`,
  )
    .bind(fromIso, toIso)
    .all<Row>();
  return c.json({ from, to, groupBy, usage: usage.results, cost: cost.results });
});
