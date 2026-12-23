import { gunzipSync, gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Observation } from "../src/types";
import { fakeBucket, fakeState } from "./fake-do";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
const alerts = vi.hoisted(() => [] as { name: string }[]);
vi.mock("../src/alert", async (original) => ({
  ...(await original<typeof import("../src/alert")>()),
  alert: async (_env: unknown, a: { name: string }) => void alerts.push(a),
}));
const { ProjectStore } = await import("../src/store/project");
const { exportStore, importHistory } = await import("../src/ingest/history");

const DAY = 86_400_000;
const T0 = Date.parse("2026-10-05T10:30:00Z");

/** A span line as scripts/import-langfuse.py writes it. */
function line(span_id: string, trace_id: string, over: Record<string, unknown> = {}) {
  return {
    span_id, trace_id, parent_span_id: null, name: "chat", type: "GENERATION", start_ms: T0, end_ms: T0 + 1000, completion_start_ms: null,
    environment: "default", release: null, version: null, trace_name: "Turn", user_id: "ann", session_id: "s1", tags: '["a"]', level: "DEFAULT",
    status_message: null, model: "m", model_parameters: null, usage: '{"input":100,"output":10,"total":110}', cost: '{"total":0.5}',
    cost_source: "calculated", pricing_tier: null, total_tokens: 110, total_cost: 0.5, input: `in ${span_id}`, output: `out ${span_id}`,
    input_chars: 5, output_chars: 6, metadata: '{"k":"v"}', service_name: "svc", scope_name: null, sdk_name: null, is_root: 1,
    raw_key: "langfuse-import", hash: `lf-${span_id}`, ingested_ms: T0 + 2000, ...over,
  };
}
type SpanLine = ReturnType<typeof line>;

function setup() {
  const state = fakeState();
  const TRACES = fakeBucket();
  const env = { HOT_DAYS: "14", MOVE_OLD_TRACES: "all", TRACES } as Record<string, unknown>;
  const store = new ProjectStore(state as never, env as never);
  env.PROJECT = { idFromName: (id: string) => id, get: () => store };
  let n = 0;
  const run = (traces: { id: string; name?: string | null; input?: string; chars?: number; spans: SpanLine[] }[]) => {
    const text = traces
      .flatMap((t) => [
        { trace: { trace_id: t.id, name: t.name ?? null, input: t.input ?? null, output: null, chars: t.chars ?? 100 } },
        ...t.spans.map((span) => ({ span })),
      ])
      .map((l) => JSON.stringify(l))
      .join("\n");
    // The member sits inside a larger file, as in production.
    const gz = gzipSync(text);
    const key = `import/${n++}`;
    TRACES.files.set(key, new Uint8Array(Buffer.concat([gzipSync("other"), gz, gzipSync("other")])));
    return importHistory(env as never, { kind: "import", projectId: "prj_a", key, offset: gzipSync("other").length, length: gz.length, result: `${key}.done` });
  };
  return { store, state, TRACES, env, run };
}
type Store = InstanceType<typeof ProjectStore>;

async function totals(s: Store) {
  const sum = (rows: Record<string, unknown>[], columns: string[]) => columns.map((c) => Math.round(rows.reduce((a, r) => a + Number(r[c]), 0) * 1e6) / 1e6);
  return {
    rollups: sum(await s.rollups({ from: 0, to: Date.now() + DAY, bucket: "day" }), ["observations", "generations", "errors", "input_tokens", "total_tokens", "cost"]),
    users: sum(await s.dimTop({ from: 0, to: Date.now() + DAY, dim: "user" }), ["observations", "total_tokens", "cost"]),
    traces: sum(await s.listTraces({ limit: 500 }), ["observation_count", "generation_count", "error_count", "total_tokens", "total_cost"]),
  };
}

const live = (spanId: string, traceId: string, over: Partial<Observation> = {}): Observation => ({
  projectId: "prj_a", traceId, spanId, parentSpanId: null, name: "chat", type: "GENERATION", startTime: T0, endTime: T0 + 1000,
  completionStartTime: null, environment: "default", release: null, version: null, traceName: "Turn", userId: "ann", sessionId: "s1", tags: [],
  level: "DEFAULT", statusMessage: null, model: "m", modelParameters: null, usage: { input: 100, output: 10 }, cost: { total: 0.7 },
  costSource: "calculated", pricingTier: null, totalTokens: 110, totalCost: 0.7, input: "live in", output: "live out", traceInput: null,
  traceOutput: null, metadata: {}, serviceName: "svc", scopeName: null, sdkName: null, isRoot: true, rawKey: "raw/k", ingestedAt: T0, ...over,
});

beforeEach(() => void (alerts.length = 0));

describe("history import", () => {
  it("adds traces that open in full and count once, without filling the store", async () => {
    const { store, run } = setup();
    const child = line("s2", "t1", { parent_span_id: "s1", is_root: 0, type: "TOOL", name: "bash", level: "ERROR", usage: "{}", total_tokens: 0, total_cost: 0 });
    const r = await run([{ id: "t1", input: "the question ".repeat(100), spans: [line("s1", "t1"), child] }, { id: "t2", name: "Named", spans: [line("s3", "t2", { trace_name: null })] }]);
    expect(r).toEqual({ traces: 2, added: 3, known: 0, tokens: 220, cost: 1 });

    expect(await totals(store)).toEqual({ rollups: [3, 2, 1, 200, 220, 1], users: [3, 220, 1], traces: [3, 2, 1, 220, 1] });
    expect((await store.stats()).observations).toBe(0);
    const t1 = await store.getTrace("t1");
    expect(t1.observations.map((o) => o.span_id)).toEqual(["s1", "s2"]);
    expect(t1.trace).toMatchObject({ name: "Turn", root_span_id: "s1", input_preview: "the question ".repeat(100), output_preview: "out s1" });
    expect(((await store.listTraces({})).find((t) => t.trace_id === "t1")!.input_preview as string).length).toBe(200);
    expect(await store.getObservation("s2", "t1")).toMatchObject({ input: "in s2", output: "out s2", metadata: '{"k":"v"}' });
    expect((await store.getTrace("t2")).trace!.name).toBe("Named");
  });

  it("changes nothing when it runs again", async () => {
    const { store, run, TRACES } = setup();
    const traces = [{ id: "t1", spans: [line("s1", "t1"), line("s2", "t1")] }, { id: "big", chars: 9e9, spans: [line("s3", "big")] }];
    await run(traces);
    const before = await totals(store);
    const files = [...TRACES.files.keys()].filter((k) => k.startsWith("traces/")).sort();
    expect(await run(traces)).toMatchObject({ added: 0, known: 3 });
    expect(await totals(store)).toEqual(before);
    expect([...TRACES.files.keys()].filter((k) => k.startsWith("traces/")).sort()).toEqual(files);
  });

  it("skips spans BeeTrace has, in the store or already moved, and keeps their numbers", async () => {
    const { store, run } = setup();
    await store.ingest("prj_a", [live("s1", "t1")]);
    expect(await run([{ id: "t1", spans: [line("s1", "t1"), line("s2", "t1")] }])).toMatchObject({ added: 1, known: 1, cost: 0.5 });
    const after = { rollups: [2, 2, 0, 200, 220, 1.2], users: [2, 220, 1.2], traces: [2, 2, 0, 220, 1.2] };
    expect(await totals(store)).toEqual(after);
    expect((await store.getTrace("t1")).observations).toHaveLength(2);
    expect((await store.getObservation("s1", "t1"))!.output).toBe("live out");

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY });
    await store.alarm(); // moves what the store held into the same trace's files
    vi.useRealTimers();
    expect((await store.stats()).observations).toBe(0);
    expect((await store.getTrace("t1")).observations).toHaveLength(2);
    expect(await run([{ id: "t1", spans: [line("s1", "t1"), line("s2", "t1"), line("s4", "t1")] }])).toMatchObject({ added: 1, known: 2 });
    expect(await totals(store)).toEqual({ rollups: [3, 3, 0, 300, 330, 1.7], users: [3, 330, 1.7], traces: [3, 3, 0, 330, 1.7] });
    expect((await store.getObservation("s1", "t1"))!.output).toBe("live out");
    expect(alerts.filter((a) => a.name !== "traces_moved")).toEqual([]);
  });

  it("does not count a span again when its client sends it again later", async () => {
    const { store, run } = setup();
    await run([{ id: "t1", spans: [line("s1", "t1")] }]);
    await store.ingest("prj_a", [live("s1", "t1", { ingestedAt: Date.now() })]);
    expect((await totals(store)).rollups).toEqual([1, 1, 0, 100, 110, 0.7]);
    expect((await totals(store)).traces).toEqual([1, 1, 0, 110, 0.7]);
  });

  it("does not overwrite a trace that changed meanwhile, and gets it right on the retry", async () => {
    const { store, run, TRACES } = setup();
    await store.ingest("prj_a", [live("s1", "t1")]);
    let once = true;
    TRACES.hooks.beforeGet = async (key) => {
      if (!key.includes("/t1/") || !once) return;
      once = false;
      await store.ingest("prj_a", [live("s2", "t1")]);
    };
    const traces = [{ id: "t1", spans: [line("s2", "t1"), line("s3", "t1")] }, { id: "t2", spans: [line("s4", "t2")] }];
    await expect(run(traces)).rejects.toThrow("1 traces changed");
    expect((await totals(store)).rollups).toEqual([3, 3, 0, 300, 330, 1.9]);
    expect(await run(traces)).toMatchObject({ added: 1, known: 2 });
    expect((await totals(store)).rollups).toEqual([4, 4, 0, 400, 440, 2.4]);
    expect((await store.getTrace("t1")).observations).toHaveLength(3);
  });

  it("handles a trace with more spans than one index holds", async () => {
    const { store, run, TRACES } = setup();
    const spans = Array.from({ length: 12_000 }, (_, i) => line(`s${i}`, "t1", { start_ms: T0 + i, input: null, output: null }));
    expect(await run([{ id: "t1", chars: 5e6, spans }])).toMatchObject({ added: 12_000 });
    expect([...TRACES.files.keys()].filter((k) => k.includes(".page.")).length).toBe(2);
    const trace = await store.getTrace("t1");
    expect(trace.trace!.observation_count).toBe(12_000);
    expect(trace.observations.length).toBe(10_000);
    expect(trace.observations[9_999]!.span_id).toBe("s9999");
    expect((await store.getObservation("s11999", "t1"))!.metadata).toBe('{"k":"v"}');
    expect((await store.getObservation("s3", "t1"))!.metadata).toBe('{"k":"v"}');
    expect(await run([{ id: "t1", chars: 5e6, spans }])).toMatchObject({ added: 0, known: 12_000 });
    // A newer version of a span in an old page replaces it, once.
    await store.ingest("prj_a", [live("s3", "t1", { ingestedAt: Date.now() })]);
    expect((await totals(store)).rollups[0]).toBe(12_000);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DAY });
    await store.alarm();
    vi.useRealTimers();
    expect((await store.stats()).observations).toBe(0);
    expect((await store.getObservation("s3", "t1"))!.output).toBe("live out");
    expect((await store.getTrace("t1")).observations.filter((o) => o.span_id === "s3")).toHaveLength(1);
    expect(alerts.filter((a) => a.name !== "traces_moved")).toEqual([]);
  });

  it("adds the details of a span that was counted before and lost, without counting it", async () => {
    const { store, TRACES, env } = setup();
    const text = [{ trace: { trace_id: "t1", name: null, input: null, output: null, chars: 9 } }, { span: line("s1", "t1"), counted: true }].map((l) => JSON.stringify(l)).join("\n");
    TRACES.files.set("k", new Uint8Array(gzipSync(text)));
    await importHistory(env as never, { kind: "import", projectId: "prj_a", key: "k", offset: 0, length: 1e6, result: "r" });
    expect(await totals(store)).toEqual({ rollups: [0, 0, 0, 0, 0, 0], users: [0, 0, 0], traces: [1, 1, 0, 110, 0.5] });
    expect((await store.getObservation("s1", "t1"))!.output).toBe("out s1");
  });

  it("exports what the store counts", async () => {
    const { store, run, TRACES, env } = setup();
    await run([{ id: "t1", spans: [line("s1", "t1")] }]);
    await store.ingest("prj_a", [live("s2", "t2")]);
    const counts = await exportStore(env as never, { kind: "export", projectId: "prj_a", prefix: "reports/x/", tables: ["rollups", "traces", "spans"] });
    expect(counts).toEqual({ rollups: 1, traces: 2, spans: 1 });
    const row = JSON.parse(gunzipSync(TRACES.files.get("reports/x/rollups-00000.jsonl.gz")!).toString());
    expect(row).toMatchObject({ observations: 2, total_tokens: 220, cost: 1.2 });
  });
});
