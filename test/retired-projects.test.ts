/** Retired projects, end to end: the real Worker, project stores and D1 migrations on Node's SQLite. */
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { fakeState } from "./fake-do";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
const { default: worker, ProjectStore } = await import("../src/index");
const { hourlyUpkeep } = await import("../src/watch/upkeep");
const { semanticSearch } = await import("../src/search/vectors");

const MIGRATIONS = readdirSync("migrations").sort();
const HOUR = 3_600_000;

function d1(db: DatabaseSync) {
  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => statement(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    first: async () => db.prepare(sql).get(...(args as never[])) ?? null,
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
  });
  return { prepare: (sql: string) => statement(sql), batch: async (all: { run(): Promise<unknown> }[]) => Promise.all(all.map((s) => s.run())) };
}

function setup() {
  const db = new DatabaseSync(":memory:");
  for (const f of MIGRATIONS) db.exec(readFileSync(`migrations/${f}`, "utf8"));
  const objects = new Map<string, Uint8Array>();
  const queued: unknown[] = [];
  const stores = new Map<string, InstanceType<typeof ProjectStore>>();
  const alarms = new Map<string, { at: number | null }>();
  const env: Record<string, unknown> = {
    ADMIN_PASSWORD: "pw",
    HOT_DAYS: "14",
    DB: d1(db),
    RAW: {
      put: async (k: string, v: string | Uint8Array) => void objects.set(k, new Uint8Array(Buffer.from(v as string))),
      get: async (k: string) => {
        const b = objects.get(k);
        return b ? { size: b.length, body: new Blob([b as never]).stream(), arrayBuffer: async () => b.buffer, text: async () => Buffer.from(b).toString() } : null;
      },
    },
    INGEST_QUEUE: { send: async (m: unknown) => void queued.push(m) },
    PROJECT: {
      idFromName: (n: string) => n,
      get: (id: string) => {
        if (!stores.has(id)) {
          const state = fakeState();
          alarms.set(id, state.alarm);
          stores.set(id, new ProjectStore(state as never, env as never));
        }
        return stores.get(id)!;
      },
    },
  };
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
  const call = async (method: string, path: string, body?: unknown, auth = "Bearer pw") => {
    const res = await worker.fetch(
      new Request(`http://t${path}`, {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env as never,
      ctx as never,
    );
    return { status: res.status, json: (await res.json()) as any };
  };
  /** Processes everything queued, like the queue consumer does. */
  const drain = async () => {
    const messages = queued.splice(0).map((body) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() }));
    await worker.queue({ queue: "langflare-ingest", messages } as never, env as never);
    for (const m of messages) expect(m.ack).toHaveBeenCalled();
  };
  let n = 0;
  const send = async (keys: { publicKey: string; secretKey: string }, cost: number, startMs = Date.now()) => {
    const id = (++n).toString(16);
    const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
    const res = await call(
      "POST",
      "/api/public/otel/v1/traces",
      {
        resourceSpans: [{ scopeSpans: [{ scope: { name: "s" }, spans: [{
          traceId: id.padStart(32, "0"), spanId: id.padStart(16, "0"), name: "chat",
          startTimeUnixNano: `${startMs}000000`, endTimeUnixNano: `${startMs + 5}000000`,
          attributes: [
            attr("langfuse.observation.type", "generation"), attr("langfuse.observation.input", "find the honey"), attr("langfuse.user.id", "bee"),
            attr("langfuse.observation.cost_details", JSON.stringify({ total: cost })),
          ],
        }] }] }],
      },
      `Basic ${btoa(`${keys.publicKey}:${keys.secretKey}`)}`,
    );
    expect(res.status).toBe(200);
    await drain();
  };
  const create = async (name: string) => {
    const { json } = await call("POST", "/api/projects", { name });
    return { id: json.project.id as string, publicKey: json.publicKey as string, secretKey: json.secretKey as string };
  };
  const mcp = async (name: string, args: Record<string, unknown> = {}, auth?: string) => {
    const { json } = await call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, auth);
    const text = json.result.content[0].text as string;
    return json.result.isError ? { error: text } : JSON.parse(text);
  };
  return { db, env, call, send, create, mcp, alarms };
}

const NOW = Date.parse("2026-12-23T12:30:00Z");
let t: ReturnType<typeof setup>;
let live: Awaited<ReturnType<typeof t.create>>;
let old: typeof live;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  for (const m of ["error", "warn", "log"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  t = setup();
  live = await t.create("Live");
  old = await t.create("Old");
  await t.send(live, 1, NOW - 2 * HOUR);
  await t.send(old, 10, NOW - HOUR);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const project = async (id: string) => (await t.call("GET", "/api/projects")).json.data.find((p: { id: string }) => p.id === id);

describe("retiring a project", () => {
  it("adds a nullable column the previous version's queries don't notice", () => {
    const db = new DatabaseSync(":memory:");
    for (const f of MIGRATIONS.filter((m) => m < "0004")) db.exec(readFileSync(`migrations/${f}`, "utf8"));
    db.exec(`INSERT INTO projects (id, name, created_at) VALUES ('a', 'A', 1)`);
    db.exec(readFileSync("migrations/0004_retired_projects.sql", "utf8"));
    db.exec(`INSERT INTO projects (id, name, created_at) VALUES ('b', 'B', 2)`);
    expect(db.prepare(`SELECT id, retired_at FROM projects ORDER BY id`).all().map((r) => ({ ...r }))).toEqual([
      { id: "a", retired_at: null },
      { id: "b", retired_at: null },
    ]);
  });

  it("retires, keeps the first date when repeated, and restores", async () => {
    expect((await project(old.id)).retired_at).toBeNull();
    expect((await t.call("POST", `/api/projects/${old.id}/retire`)).json).toEqual({ ok: true, retired_at: NOW });
    vi.setSystemTime(NOW + HOUR);
    await t.call("POST", `/api/projects/${old.id}/retire`);
    expect((await project(old.id)).retired_at).toBe(NOW);
    expect((await project(old.id)).keys).toHaveLength(1);
    expect((await project(live.id)).retired_at).toBeNull();
    await t.call("POST", `/api/projects/${old.id}/restore`);
    expect((await project(old.id)).retired_at).toBeNull();
    expect((await t.call("GET", "/api/overview")).json.totals.cost).toBe(11);
  });

  it("answers 404 for an unknown project and needs an admin", async () => {
    expect((await t.call("POST", "/api/projects/nope/retire")).status).toBe(404);
    expect((await t.call("POST", "/api/projects/nope/restore")).status).toBe(404);
    const ownKey = `Basic ${btoa(`${old.publicKey}:${old.secretKey}`)}`;
    expect((await t.call("POST", `/api/projects/${old.id}/retire`, undefined, ownKey)).status).toBe(401);
    expect((await project(old.id)).retired_at).toBeNull();
  });
});

describe("views with a retired project", () => {
  beforeEach(async () => {
    await t.call("POST", `/api/projects/${old.id}/retire`);
  });

  // [path, how much of the data it shows: 1 = live only, 10 = retired only, 11 = both]
  const views: [string, (j: any) => number][] = [
    ["/api/overview?", (j) => j.totals.cost],
    ["/api/top?dim=user", (j) => j.data[0].cost],
    ["/api/trace-names?", (j) => j.total],
    ["/api/traces?", (j) => j.data.reduce((s: number, r: any) => s + r.total_cost, 0)],
    ["/api/search?q=honey", (j) => j.data.reduce((s: number, r: any) => s + r.total_cost, 0)],
  ];
  it.each(views)("%s leaves it out by default, includes it on request, and shows it when named", async (path, amount) => {
    const get = async (extra: string) => (await t.call("GET", `${path}${extra}`)).json;
    const count = path.includes("trace-names");
    const byDefault = await get("");
    expect(amount(byDefault)).toBe(1);
    expect(byDefault.retiredExcluded).toBe(1);
    const all = await get("&includeRetired=true");
    expect(amount(all)).toBe(count ? 2 : 11);
    expect(all.retiredExcluded).toBe(0);
    const named = await get(`&projectId=${old.id}`);
    expect(amount(named)).toBe(count ? 1 : 10);
    expect(named.retiredExcluded).toBe(0);
  });

  it("still opens its traces", async () => {
    const { data } = (await t.call("GET", `/api/traces?projectId=${old.id}`)).json;
    const res = await t.call("GET", `/api/projects/${old.id}/traces/${data[0].trace_id}`);
    expect(res.status).toBe(200);
    expect(res.json.observations).toHaveLength(1);
  });

  it("keeps semantic search results for the active projects", async () => {
    const matches = [
      { id: `${old.id}:s1`, score: 0.9, metadata: { project: old.id, trace: "t1" } },
      { id: `${live.id}:s2`, score: 0.8, metadata: { project: live.id, trace: "t2" } },
    ];
    const query = vi.fn(async (_v: unknown, _o: { filter?: unknown }) => ({ matches }));
    const env = { AI: { run: async () => ({ data: [[1, 2]] }) }, VECTORS: { query }, EMBED_DIMS: "2" } as never;
    const hits = await semanticSearch(env, "honey", { excludeProjectIds: [old.id] });
    expect(hits.map((h) => h.projectId)).toEqual([live.id]);
    expect(query.mock.calls[0]![1].filter).toEqual({ project: { $nin: [old.id] } });
    expect(await semanticSearch(env, "honey", {})).toHaveLength(2);
    expect(query.mock.calls[1]![1].filter).toBeUndefined();
  });
});

describe("a retired project keeps working", () => {
  beforeEach(async () => {
    await t.call("POST", `/api/projects/${old.id}/retire`);
  });

  it("accepts new traces with its keys, and says it received some", async () => {
    expect((await project(old.id)).received_after_retired_ms).toBeNull();
    vi.setSystemTime(NOW + 2 * HOUR);
    // Started before the project was retired, sent after: what counts is when it arrived.
    await t.send(old, 5, NOW - 3 * HOUR);
    expect((await project(old.id)).received_after_retired_ms).toBe(NOW + 2 * HOUR);
    expect((await t.call("GET", `/api/overview?projectId=${old.id}`)).json.totals.cost).toBe(15);
    await t.call("POST", `/api/projects/${old.id}/restore`);
    expect((await project(old.id)).received_after_retired_ms).toBeNull();
  });

  it("stays covered by hourly upkeep and the lost-upload list", async () => {
    t.alarms.get(old.id)!.at = null;
    const log = vi.mocked(console.log);
    log.mockClear();
    await hourlyUpkeep(t.env as never);
    expect(t.alarms.get(old.id)!.at).not.toBeNull();
    const statuses = log.mock.calls.map((c) => JSON.parse(String(c[0]))).filter((e) => e.name === "store_status");
    expect(statuses.map((e) => e.project).sort()).toEqual([live.id, old.id].sort());

    t.db.prepare(`INSERT INTO dead_letters VALUES ('k', ?, '{}', 'open', 'boom', 1, 1)`).run(old.id);
    expect((await t.call("GET", "/api/dead-letters")).json.data).toHaveLength(1);
    expect((await t.call("POST", "/api/dead-letters/replay", { all: true })).json.queued).toBe(1);
  });
});

describe("MCP with a retired project", () => {
  beforeEach(async () => {
    await t.call("POST", `/api/projects/${old.id}/retire`);
  });

  it("marks it in list_projects", async () => {
    const list = await t.mcp("list_projects");
    expect(list.map((p: any) => [p.name, p.retired])).toEqual([["Live", undefined], ["Old", true]]);
  });

  it("leaves it out of all-project calls unless asked, and reaches it by name", async () => {
    const names = (r: any[]) => r.map((x) => x.project).sort();
    expect(names(await t.mcp("list_traces"))).toEqual(["Live"]);
    expect(names(await t.mcp("list_traces", { include_retired: true }))).toEqual(["Live", "Old"]);
    expect(names(await t.mcp("list_traces", { project: "old" }))).toEqual(["Old"]);
    expect(names(await t.mcp("search", { query: "honey" }))).toEqual(["Live"]);
    expect(names(await t.mcp("search", { query: "honey", include_retired: true }))).toEqual(["Live", "Old"]);
    const usage = await t.mcp("usage");
    expect(names(usage.projects)).toEqual(["Live"]);
    expect(usage.retiredProjectsLeftOut).toBe(1);
    expect((await t.mcp("usage", { project: "Old" })).projects[0].totals.cost).toBe(10);
  });

  it("a project's own key still reads it without naming it", async () => {
    const own = `Basic ${btoa(`${old.publicKey}:${old.secretKey}`)}`;
    expect(await t.mcp("list_traces", {}, own)).toHaveLength(1);
  });

  it("problems skips it but still reports its lost uploads", async () => {
    t.db.prepare(`INSERT INTO dead_letters VALUES ('k', ?, '{}', 'open', 'boom', 1, 1)`).run(old.id);
    const out = await t.mcp("problems");
    expect(out.projectsChecked).toBe(1);
    expect(out.retiredProjectsLeftOut).toBe(1);
    expect(out.lostUploadsInRetiredProjects).toEqual([{ project: "Old", lostUploads: 1 }]);
    expect((await t.mcp("problems", { project: "Old" })).projects[0].problems.length).toBeGreaterThan(0);
  });
});
