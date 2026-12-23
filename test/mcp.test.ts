import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

// auth.ts only needs these from the env; the project key lookup is stubbed below.
vi.mock("../src/auth", () => ({
  checkPassword: (env: { ADMIN_PASSWORD?: string }, pw: string) => Boolean(env.ADMIN_PASSWORD) && pw === env.ADMIN_PASSWORD,
  authenticateProject: async (_env: unknown, header: string | undefined) =>
    header === `Basic ${btoa("pk-a:sk-a")}` ? "prj_a" : null,
}));

const { handleMcp } = await import("../src/mcp/server");

const H = 3_600_000;
const projects = [
  { id: "prj_a", name: "acme-agentic" },
  { id: "prj_b", name: "bankie" },
];

function env() {
  const signals = vi.fn(async ({ from, to, baselineFrom }: { from: number; to: number; baselineFrom: number }) => ({
    windowFrom: from,
    windowTo: to,
    baselineFrom,
    issues: [
      { level: "ERROR", name: "tool weather", message: "fetch failed", windowCount: 4, baselineCount: 0, firstSeenMs: to - H, lastSeenMs: to - 1000, sampleTraceId: "trace1" },
    ],
    traces: [],
    unpricedModels: [],
  }));
  const stub = { signals, listTraces: vi.fn(async () => []), getTrace: vi.fn(async () => ({ trace: null, observations: [] })) };
  const touched: string[] = [];
  return {
    touched,
    signals,
    ADMIN_PASSWORD: "admin-pw",
    DB: {
      prepare: (sql: string) => {
        const all = async () => ({ results: /dead_letters/.test(sql) ? [] : projects });
        return { all, bind: () => ({ all }) };
      },
    },
    PROJECT: {
      idFromName: (id: string) => {
        touched.push(id);
        return id;
      },
      get: () => stub,
    },
  };
}

function app() {
  const a = new Hono();
  a.all("/mcp", handleMcp as never);
  return a;
}

async function rpc(e: ReturnType<typeof env>, auth: string | null, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth) headers.authorization = auth;
  const res = await app().request("http://trace.test/mcp", { method: "POST", headers, body: JSON.stringify(body) }, e as never);
  return { status: res.status, json: res.status === 202 ? null : ((await res.json()) as Record<string, any>) };
}

const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

describe("MCP server", () => {
  it("refuses requests without valid credentials", async () => {
    expect((await rpc(env(), null, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    expect((await rpc(env(), "Bearer wrong", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });

  it("initializes, acknowledges notifications and lists tools", async () => {
    const e = env();
    const init = await rpc(e, "Bearer admin-pw", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(init.json!.result.protocolVersion).toBe("2025-06-18");
    expect(init.json!.result.instructions).toContain("problems()");
    expect((await rpc(e, "Bearer admin-pw", { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await rpc(e, "Bearer admin-pw", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.json!.result.tools.map((t: { name: string }) => t.name)).toContain("problems");
  });

  it("admin sees problems across every project, with links to the sample trace", async () => {
    const e = env();
    const res = await rpc(e, "Bearer admin-pw", call("problems"));
    const out = JSON.parse(res.json!.result.content[0].text);
    expect(out.projectsChecked).toBe(2);
    expect(out.projects[0].problems[0]).toMatchObject({ kind: "new_error", severity: "high", sampleTraceId: "trace1" });
    expect(out.projects[0].problems[0].link).toBe("http://trace.test/project/prj_a/traces/trace1");
    expect(e.touched.sort()).toEqual(["prj_a", "prj_b"]);
  });

  it("a project's own keys only reach that project", async () => {
    const e = env();
    const auth = `Basic ${btoa("pk-a:sk-a")}`;
    const out = JSON.parse((await rpc(e, auth, call("problems"))).json!.result.content[0].text);
    expect(out.projectsChecked).toBe(1);
    expect(e.touched).toEqual(["prj_a"]);
    const denied = await rpc(e, auth, call("list_traces", { project: "bankie" }));
    expect(denied.json!.result.isError).toBe(true);
    expect(denied.json!.result.content[0].text).toContain('No project "bankie"');
  });

  it("uses the window and baseline asked for", async () => {
    const e = env();
    await rpc(e, "Bearer admin-pw", call("problems", { project: "bankie", since: "6h", baseline_days: 3 }));
    const { from, to, baselineFrom } = e.signals.mock.calls[0]![0];
    expect(Math.round((to - from) / H)).toBe(6);
    expect(Math.round((from - baselineFrom) / H)).toBe(72);
  });

  it("returns tool errors as results, not crashes", async () => {
    const e = env();
    const bad = await rpc(e, "Bearer admin-pw", call("problems", { since: "yesterday" }));
    expect(bad.json!.result.isError).toBe(true);
    const missing = await rpc(e, "Bearer admin-pw", call("get_trace", { trace_id: "x" }));
    expect(missing.json!.result.content[0].text).toContain("Name the project");
    const unknown = await rpc(e, "Bearer admin-pw", { jsonrpc: "2.0", id: 9, method: "resources/list" });
    expect(unknown.json!.error.code).toBe(-32601);
  });
});
