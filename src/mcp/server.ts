/**
 * MCP server (Streamable HTTP, stateless JSON responses) at /mcp, so AI agents can watch BeeTrace:
 * find problems early, then drill into the traces behind them.
 *
 * Auth, either:
 *  - `Authorization: Bearer <ADMIN_PASSWORD>`: every project;
 *  - `Authorization: Basic base64(publicKey:secretKey)`: a project's own ingest keys, which can then
 *    read that project only (like Langfuse's public API). An app's keys can't see other projects.
 * Read-only: no tool changes anything.
 */
import type { Context } from "hono";
import { authenticateProject, checkPassword } from "../auth";
import { errorText } from "../alert";
import type { Env } from "../env";
import { semanticSearchOn } from "../search/vectors";
import { UNREADABLE } from "../store/trace-files";
import { findProblems, lostUploads, parseSince, type Problem } from "../watch/problems";

type Ctx = Context<{ Bindings: Env }>;
type Row = Record<string, unknown>;
type Scope = { kind: "admin" } | { kind: "project"; projectId: string };
type Project = { id: string; name: string; retired_at?: number | null };

const HOUR = 3_600_000;
const DAY = 86_400_000;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VERSION = "0.2.0";

const INSTRUCTIONS = `BeeTrace records LLM traces (every model call, tool call and agent step, with tokens, cost, latency and errors) for BeeNex's apps.
Watch loop: problems() first. It compares the last 24 h with the 7 days before and lists what is wrong or heading that way: new or rising errors and warnings, rising failure rate, empty answers, slower or costlier traces, traffic that stopped, models with no price. High severity first.
Then get_trace(sampleTraceId) to see the steps, and get_observation(span_id) for one step's full input and output. list_traces and search find more examples. Fix the cause in the app's code or config, deploy, and check problems() again later: a fixed problem stops appearing.
Times accept 30m, 24h, 7d or ISO timestamps. Traces and usage totals are kept forever. Traces older than about 14 days open more slowly, need trace_id in get_observation, and are not covered by search. Everything here is read-only.
Retired projects (projects the owner put away) are left out when no project is named; name one, or pass include_retired: true, to read them.`;

const projectArg = { type: "string", description: "Project name or id. Optional when your key belongs to one project." };
const includeRetiredArg = { type: "boolean", description: "When no project is named, also cover retired projects (default false)." };
const sinceArg = (fallback: string) => ({ type: "string", description: `Start of the window: 30m, 24h, 7d or an ISO timestamp (default ${fallback}).` });

const TOOLS = [
  {
    name: "problems",
    description:
      "What needs fixing, per project: new or rising errors and warnings, rising failure rate, empty outputs, slower, costlier or heavier traces, traffic that stopped, unpriced models. Compares the window (default last 24h) with a baseline before it (default 7 days). Each problem has a severity, numbers and usually a sampleTraceId to open with get_trace.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        since: sinceArg("24h"),
        baseline_days: { type: "number", description: "Days before the window to compare with (default 7, max 13)." },
        include_retired: includeRetiredArg,
        min_severity: { type: "string", enum: ["high", "medium", "low"], description: "Leave out less severe problems (default low: show all)." },
      },
    },
  },
  {
    name: "list_projects",
    description: "Projects this key can read. Retired ones come last, marked retired: true.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_traces",
    description: "Recent traces, newest first, with duration, errors, tokens, cost and short input/output previews.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        include_retired: includeRetiredArg,
        since: sinceArg("24h"),
        errors_only: { type: "boolean", description: "Only traces with at least one error." },
        name: { type: "string", description: "Exact trace name." },
        user_id: { type: "string" },
        session_id: { type: "string" },
        limit: { type: "number", description: "Default 20, max 100." },
      },
    },
  },
  {
    name: "get_trace",
    description: "One trace and its steps (observations) in order: type, name, model, timing, level and status message, tokens and cost. Inputs and outputs are left out: use get_observation.",
    inputSchema: {
      type: "object",
      properties: { project: projectArg, trace_id: { type: "string" } },
      required: ["trace_id"],
    },
  },
  {
    name: "get_observation",
    description: "One step in full, including its input and output (truncated to max_chars each).",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        span_id: { type: "string" },
        trace_id: { type: "string", description: "The trace it belongs to. Required for traces older than about 14 days." },
        max_chars: { type: "number", description: "Default 6000, max 50000." },
      },
      required: ["span_id"],
    },
  },
  {
    name: "search",
    description: "Find steps by text in their name, input or output. keyword (default) or semantic (only when embeddings are turned on). Covers recent traces only (about 14 days); find older ones with list_traces.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        project: projectArg,
        include_retired: includeRetiredArg,
        mode: { type: "string", enum: ["keyword", "semantic"] },
      },
      required: ["query"],
    },
  },
  {
    name: "usage",
    description: "Calls, errors, tokens and cost in a period, in total and grouped by model, type or environment.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        include_retired: includeRetiredArg,
        since: sinceArg("7d"),
        group_by: { type: "string", enum: ["model", "type", "environment"] },
      },
    },
  },
];

class ToolError extends Error {}

function store(env: Env, projectId: string) {
  return env.PROJECT.get(env.PROJECT.idFromName(projectId));
}

async function resolveScope(c: Ctx): Promise<Scope | null> {
  const auth = c.req.header("authorization");
  if (!auth) return null;
  if (auth.toLowerCase().startsWith("bearer ")) return checkPassword(c.env, auth.slice(7).trim()) ? { kind: "admin" } : null;
  const projectId = await authenticateProject(c.env, auth);
  return projectId ? { kind: "project", projectId } : null;
}

async function visibleProjects(env: Env, scope: Scope): Promise<Project[]> {
  // Active projects first, so a name shared with a retired project means the active one.
  const { results } = await env.DB.prepare(`SELECT id, name, retired_at FROM projects ORDER BY retired_at IS NOT NULL, name`).all<Project>();
  return scope.kind === "admin" ? results : results.filter((p) => p.id === scope.projectId);
}

const label = (p: Project) => (p.retired_at ? `${p.name} (retired)` : p.name);

/**
 * The projects a call is about: the one named (retired or not), or all visible ones when none is
 * named. "All" leaves out retired projects unless asked for; a project's own key always reads it.
 */
async function pickProjects(env: Env, scope: Scope, args: Row, required = false): Promise<{ projects: Project[]; retired: Project[] }> {
  const visible = await visibleProjects(env, scope);
  const name = args.project;
  if (typeof name === "string" && name.trim()) {
    const wanted = name.trim().toLowerCase();
    const found = visible.find((p) => p.id.toLowerCase() === wanted || p.name.toLowerCase() === wanted);
    if (!found) throw new ToolError(`No project "${name}" for this key. Projects: ${visible.map(label).join(", ") || "none"}.`);
    return { projects: [found], retired: [] };
  }
  const keepAll = scope.kind === "project" || args.include_retired === true;
  const projects = keepAll ? visible : visible.filter((p) => !p.retired_at);
  if (required && projects.length !== 1) {
    throw new ToolError(`Name the project (project: name or id). Projects: ${visible.map(label).join(", ")}.`);
  }
  return { projects, retired: keepAll ? [] : visible.filter((p) => p.retired_at) };
}

async function lostUploadCounts(env: Env, projects: Project[]): Promise<{ project: string; lostUploads: number }[]> {
  const { results } = await env.DB.prepare(`SELECT project_id, COUNT(*) AS n FROM dead_letters WHERE status = 'open' GROUP BY project_id`).all<{
    project_id: string;
    n: number;
  }>();
  return projects.flatMap((p) => {
    const n = results.find((r) => r.project_id === p.id)?.n;
    return n ? [{ project: p.name, lostUploads: n }] : [];
  });
}

const clip = (v: unknown, n: number) => {
  if (v === null || v === undefined) return null;
  const s = String(v);
  return s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s;
};
const iso = (ms: unknown) => (ms === null || ms === undefined || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString());
const num = (v: unknown, fallback: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
};

async function callTool(c: Ctx, scope: Scope, name: string, args: Row): Promise<unknown> {
  const env = c.env;
  const origin = new URL(c.req.url).origin;
  const now = Date.now();

  switch (name) {
    case "list_projects":
      return (await visibleProjects(env, scope)).map((p) => ({
        id: p.id,
        name: p.name,
        ...(p.retired_at ? { retired: true, retiredAt: iso(p.retired_at) } : {}),
        dashboard: `${origin}/project/${p.id}`,
      }));

    case "problems": {
      const { projects, retired } = await pickProjects(env, scope, args);
      const from = parseSince(args.since, now, DAY);
      const baselineDays = Math.min(Number(args.baseline_days) > 0 ? Number(args.baseline_days) : 7, 13);
      const baselineFrom = from - baselineDays * DAY;
      const order = { high: 0, medium: 1, low: 2 } as const;
      const floor = order[(args.min_severity as keyof typeof order) ?? "low"] ?? 2;
      const perProject = await Promise.all(
        projects.map(async (p) => {
          const signals = await store(env, p.id).signals({ from, to: now, baselineFrom });
          const lost = await env.DB.prepare(
            `SELECT first_seen, updated_at, error FROM dead_letters WHERE project_id = ? AND status = 'open' ORDER BY updated_at DESC LIMIT 200`,
          )
            .bind(p.id)
            .all<{ first_seen: number; updated_at: number; error: string | null }>();
          const problems = [...lostUploads(lost.results), ...findProblems(signals as Parameters<typeof findProblems>[0])].filter((x) => order[x.severity] <= floor);
          return { project: p, problems };
        }),
      );
      const shown = perProject.filter((x) => x.problems.length > 0);
      // Lost data is reported whatever the project's state: retired means hidden, not abandoned.
      const retiredLost = retired.length === 0 ? [] : await lostUploadCounts(env, retired);
      return {
        window: { from: iso(from), to: iso(now) },
        baseline: { from: iso(baselineFrom), to: iso(from) },
        projectsChecked: projects.length,
        ...(retired.length > 0 && { retiredProjectsLeftOut: retired.length }),
        ...(retiredLost.length > 0 && { lostUploadsInRetiredProjects: retiredLost }),
        problemCount: shown.reduce((s, x) => s + x.problems.length, 0),
        projects: shown.map(({ project, problems }) => ({
          project: project.name,
          projectId: project.id,
          problems: problems.slice(0, 40).map((x: Problem) => ({
            ...x,
            firstSeen: iso(x.firstSeenMs),
            lastSeen: iso(x.lastSeenMs),
            firstSeenMs: undefined,
            lastSeenMs: undefined,
            link: x.sampleTraceId ? `${origin}/project/${project.id}/traces/${x.sampleTraceId}` : `${origin}/project/${project.id}`,
          })),
          more: Math.max(0, problems.length - 40),
        })),
      };
    }

    case "list_traces": {
      const { projects } = await pickProjects(env, scope, args);
      const limit = num(args.limit, 20, 100);
      const query = {
        from: parseSince(args.since, now, DAY),
        limit,
        errorsOnly: args.errors_only === true,
        name: typeof args.name === "string" ? args.name : undefined,
        userId: typeof args.user_id === "string" ? args.user_id : undefined,
        sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
      };
      const rows = (
        await Promise.all(
          projects.map(async (p) => ((await store(env, p.id).listTraces(query)) as Row[]).map((t): Row => ({ ...t, project: p.name, project_id: p.id }))),
        )
      )
        .flat()
        .sort((a, b) => Number(b.start_ms) - Number(a.start_ms))
        .slice(0, limit);
      return rows.map((t) => ({
        project: t.project,
        traceId: t.trace_id,
        name: t.name,
        start: iso(t.start_ms),
        durationMs: Math.round(Number(t.end_ms) - Number(t.start_ms)),
        errors: t.error_count,
        observations: t.observation_count,
        totalTokens: t.total_tokens,
        totalCost: t.total_cost,
        userId: t.user_id,
        sessionId: t.session_id,
        environment: t.environment,
        input: clip(t.input_preview, 300),
        output: clip(t.output_preview, 300),
        link: `${origin}/project/${t.project_id}/traces/${t.trace_id}`,
      }));
    }

    case "get_trace": {
      const { projects: [p] } = await pickProjects(env, scope, args, true);
      const result = (await store(env, p!.id).getTrace(String(args.trace_id ?? ""))) as { trace: Row | null; observations: Row[]; fileError?: string };
      if (!result.trace && result.observations.length === 0) throw new ToolError("Trace not found.");
      const t = result.trace;
      return {
        ...(result.fileError && { incomplete: result.fileError }),
        trace: t && {
          traceId: t.trace_id,
          name: t.name,
          start: iso(t.start_ms),
          durationMs: Math.round(Number(t.end_ms) - Number(t.start_ms)),
          errors: t.error_count,
          totalTokens: t.total_tokens,
          totalCost: t.total_cost,
          userId: t.user_id,
          sessionId: t.session_id,
          environment: t.environment,
          release: t.release,
          tags: t.tags,
          input: clip(t.input_preview, 1000),
          output: clip(t.output_preview, 1000),
          link: `${origin}/project/${p!.id}/traces/${t.trace_id}`,
        },
        observations: result.observations.slice(0, 300).map((o) => ({
          spanId: o.span_id,
          parentSpanId: o.parent_span_id,
          type: o.type,
          name: o.name,
          model: o.model,
          start: iso(o.start_ms),
          durationMs: o.end_ms === null ? null : Math.round(Number(o.end_ms) - Number(o.start_ms)),
          level: o.level,
          statusMessage: clip(o.status_message, 500),
          totalTokens: o.total_tokens,
          totalCost: o.total_cost,
          inputChars: o.input_chars,
          outputChars: o.output_chars,
        })),
        moreObservations: Math.max(0, result.observations.length - 300),
      };
    }

    case "get_observation": {
      const { projects: [p] } = await pickProjects(env, scope, args, true);
      const traceId = typeof args.trace_id === "string" && args.trace_id ? args.trace_id : undefined;
      let row: Row | null;
      try {
        row = (await store(env, p!.id).getObservation(String(args.span_id ?? ""), traceId)) as Row | null;
      } catch (err) {
        const message = errorText(err);
        if (message.includes(UNREADABLE)) throw new ToolError(message.slice(message.indexOf(UNREADABLE)));
        throw err;
      }
      if (!row) throw new ToolError(traceId ? "Observation not found in this trace." : "Observation not found. If its trace is older than about 14 days, pass trace_id too.");
      const max = num(args.max_chars, 6000, 50_000);
      const { input, output, raw_key: _r, embedded: _e, ingested_ms: _i, ...rest } = row;
      return { ...rest, start: iso(row.start_ms), end: iso(row.end_ms), input: clip(input, max), output: clip(output, max) };
    }

    case "search": {
      const text = String(args.query ?? "").trim();
      if (!text) throw new ToolError("query is required.");
      const { projects, retired } = await pickProjects(env, scope, args);
      if (args.mode === "semantic") {
        if (!semanticSearchOn(env)) throw new ToolError("Semantic search is turned off; use keyword.");
        const { semanticSearch } = await import("../search/vectors");
        const allowed = new Set(projects.map((p) => p.id));
        const hits = (await semanticSearch(env, text, { projectId: projects.length === 1 ? projects[0]!.id : undefined, excludeProjectIds: retired.map((p) => p.id), topK: 30 })).filter((h) =>
          allowed.has(h.projectId),
        );
        const byProject = new Map<string, string[]>();
        for (const h of hits) byProject.set(h.projectId, [...(byProject.get(h.projectId) ?? []), h.spanId]);
        const rows = (
          await Promise.all(
            [...byProject.entries()].map(async ([id, spans]) =>
              ((await store(env, id).getObservationsLight(spans)) as Row[]).map((r): Row => ({ ...r, project_id: id })),
            ),
          )
        ).flat();
        return rows.map((r) => ({ project_id: r.project_id, traceId: r.trace_id, spanId: r.span_id, name: r.name, type: r.type, start: iso(r.start_ms), level: r.level }));
      }
      const rows = (
        await Promise.all(projects.map(async (p) => ((await store(env, p.id).search(text, 30)) as Row[]).map((r): Row => ({ ...r, project: p.name }))))
      )
        .flat()
        .sort((a, b) => Number(b.start_ms) - Number(a.start_ms))
        .slice(0, 50);
      return rows.map((r) => ({ project: r.project, traceId: r.trace_id, spanId: r.span_id, name: r.name, type: r.type, model: r.model, level: r.level, start: iso(r.start_ms), snippet: r.snippet }));
    }

    case "usage": {
      const { projects, retired } = await pickProjects(env, scope, args);
      const from = parseSince(args.since, now, 7 * DAY);
      const groupBy = ["model", "type", "environment"].includes(String(args.group_by)) ? (args.group_by as "model" | "type" | "environment") : null;
      const fields = ["observations", "errors", "generations", "total_tokens", "cost"] as const;
      const result = await Promise.all(
        projects.map(async (p) => {
          const rows = (await store(env, p.id).rollups({ from: Math.floor(from / HOUR) * HOUR, to: now, bucket: "day", groupBy })) as Row[];
          const totals: Row = {};
          const groups = new Map<string, Row>();
          for (const r of rows) {
            const g = groups.get(String(r.key)) ?? { key: r.key };
            for (const f of fields) {
              totals[f] = Number(totals[f] ?? 0) + Number(r[f] ?? 0);
              g[f] = Number(g[f] ?? 0) + Number(r[f] ?? 0);
            }
            groups.set(String(r.key), g);
          }
          return {
            project: p.name,
            totals,
            ...(groupBy && { [`by_${groupBy}`]: [...groups.values()].sort((a, b) => Number(b.cost) - Number(a.cost)).slice(0, 30) }),
          };
        }),
      );
      return { from: iso(from), to: iso(now), ...(retired.length > 0 && { retiredProjectsLeftOut: retired.length }), projects: result };
    }

    default:
      throw new ToolError(`Unknown tool ${name}.`);
  }
}

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Row };

async function handleOne(c: Ctx, scope: Scope, msg: RpcRequest): Promise<Row | null> {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (msg.method) {
    case "initialize": {
      const requested = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "beetrace", title: "BeeTrace", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return isNotification ? null : ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments as Row | undefined) ?? {};
      try {
        const result = await callTool(c, scope, name, args);
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 1) }] });
      } catch (err) {
        const known = err instanceof ToolError || (err instanceof Error && err.message.startsWith("Can't read the time"));
        if (!known) console.error("mcp tool failed", name, err);
        return ok({ content: [{ type: "text", text: known ? (err as Error).message : "The tool failed. Try again." }], isError: true });
      }
    }
    default:
      if (isNotification || msg.method?.startsWith("notifications/")) return null;
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcp(c: Ctx): Promise<Response> {
  if (c.req.method !== "POST") return c.json({ error: "Use POST (stateless Streamable HTTP; no SSE stream)." }, 405, { Allow: "POST" });
  const scope = await resolveScope(c);
  if (!scope) {
    return c.json({ error: "Send Authorization: Bearer <admin password> or Basic base64(publicKey:secretKey)." }, 401, {
      "WWW-Authenticate": 'Basic realm="BeeTrace"',
    });
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const batch = Array.isArray(body);
  const messages = (batch ? body : [body]) as RpcRequest[];
  const replies = (await Promise.all(messages.map((m) => handleOne(c, scope, m)))).filter((r): r is Row => r !== null);
  if (replies.length === 0) return c.body(null, 202);
  return c.json(batch ? replies : replies[0]!);
}
