import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const alerts = vi.hoisted(() => [] as { name: string; level?: string; extra?: Record<string, unknown> }[]);
vi.mock("../src/alert", async (original) => ({
  ...(await original<typeof import("../src/alert")>()),
  alert: async (_env: unknown, a: { name: string }) => void alerts.push(a),
}));
const { ProjectStore } = await import("../src/store/project");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-23T12:00:00Z");
const OLD = NOW - 20 * DAY;

let n = 0;
function obs(startTime: number, over: Partial<Observation> = {}): Observation {
  n++;
  return {
    projectId: "prj_a", traceId: `t${n}`, spanId: `s${n}`, parentSpanId: null, name: "chat", type: "GENERATION",
    startTime, endTime: startTime + 1000, completionStartTime: null, environment: "default", release: null, version: null,
    traceName: null, userId: "alice", sessionId: "sess", tags: ["x"], level: "DEFAULT", statusMessage: null, model: "m",
    modelParameters: { temperature: 1 }, usage: { input: 100, output: 10 }, cost: { total: 0.5 }, costSource: "provided", pricingTier: null,
    totalTokens: 110, totalCost: 0.5, input: `in ${n}`, output: `out ${n}`, traceInput: null, traceOutput: null, metadata: { k: "v" },
    serviceName: "svc", scopeName: null, sdkName: null, isRoot: true, rawKey: "raw/k", ingestedAt: startTime, ...over,
  };
}

function make(env: Record<string, unknown> = {}) {
  const state = fakeState();
  const TRACES = fakeBucket();
  const e: Record<string, unknown> = { HOT_DAYS: "14", MOVE_OLD_TRACES: "all", TRACES, ...env };
  return { store: new ProjectStore(state as never, e as never), state, TRACES, env: e };
}
type Store = InstanceType<typeof ProjectStore>;

/** Everything that counts usage, in one comparable value. */
async function totals(s: Store) {
  const sum = (rows: Record<string, unknown>[]) =>
    rows.reduce<number[]>((a, r) => [a[0]! + Number(r.observations), a[1]! + Number(r.total_tokens), a[2]! + Number(r.cost), a[3]! + Number(r.errors)], [0, 0, 0, 0]).map((x) => Math.round(x * 1e6) / 1e6);
  const traces = await s.listTraces({ limit: 500 });
  return {
    rollups: sum(await s.rollups({ from: 0, to: NOW + DAY, bucket: "day" })),
    users: sum(await s.dimTop({ from: 0, to: NOW + DAY, dim: "user" })),
    traces: traces.reduce<number[]>((a, t) => [a[0]! + 1, a[1]! + Number(t.observation_count), a[2]! + Number(t.total_tokens), a[3]! + Number(t.total_cost)], [0, 0, 0, 0]),
  };
}
const stored = async (s: Store) => Number((await s.stats()).observations);
/** Runs the alarm as Cloudflare would: again right away while there is more to do. */
async function move(s: Store, later = 2 * HOUR) {
  vi.setSystemTime(Date.now() + later);
  await s.alarm();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  alerts.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("moving old traces", () => {
  it("keeps lists, totals and every detail, and frees the store", async () => {
    const { store, TRACES } = make();
    const long = JSON.stringify([{ role: "user", content: "question ".repeat(600) }]);
    const a = obs(OLD, { traceId: "a", traceName: "Agent", input: long, output: "answer" });
    const b = obs(OLD + 5, { traceId: "a", isRoot: false, parentSpanId: a.spanId, type: "TOOL", name: "bash", level: "ERROR", statusMessage: "boom" });
    await store.ingest("prj_a", [a, b, obs(NOW - DAY, { traceId: "new" })]);
    const before = {
      totals: await totals(store),
      trace: await store.getTrace("a"),
      spans: [await store.getObservation(a.spanId), await store.getObservation(b.spanId)],
    };
    await move(store);

    expect(await stored(store)).toBe(1);
    expect(TRACES.files.size).toBe(1);
    expect(await totals(store)).toEqual(before.totals);
    const after = await store.getTrace("a");
    expect(after.fileError).toBeUndefined();
    expect(after.observations).toEqual(before.trace.observations);
    expect({ ...after.trace, file: null }).toEqual(before.trace.trace);
    expect([await store.getObservation(a.spanId, "a"), await store.getObservation(b.spanId, "a")]).toEqual(before.spans);
    expect(await store.getObservation(a.spanId)).toBeNull();

    // The row that stays in the store is small, still filterable, and still says what was asked.
    const [row] = await store.listTraces({ userId: "alice", sessionId: "sess", errorsOnly: true });
    expect(row!.trace_id).toBe("a");
    expect(String(row!.input_preview)).toMatch(/^question question/);
    expect(String(row!.input_preview).length).toBeLessThanOrEqual(200);
    expect(alerts.map((x) => x.name)).toEqual(["traces_moved"]);
    expect(alerts[0]!.extra!.totalsAfter).toEqual(alerts[0]!.extra!.totalsBefore);

    await move(store);
    expect(alerts).toHaveLength(1); // nothing left to do
  });

  it("splits a large trace into parts and reads single spans from them", async () => {
    const { store, TRACES } = make();
    const spans = Array.from({ length: 12 }, (_, i) => obs(OLD + i, { traceId: "big", input: `${i}`.padEnd(400_000, "x"), output: `漢${i}` }));
    for (const s of spans) await store.ingest("prj_a", [s]);
    await move(store);
    expect([...TRACES.files.keys()].filter((k) => k.includes(".part.")).length).toBeGreaterThan(1);
    expect((await store.getTrace("big")).observations).toHaveLength(12);
    for (const i of [0, 7, 11]) expect(await store.getObservation(spans[i]!.spanId, "big")).toMatchObject({ input: spans[i]!.input, output: `漢${i}`, metadata: '{"k":"v"}' });
  });

  it("leaves traces alone that are recent, still running, or just changed", async () => {
    const { store } = make();
    await store.ingest("prj_a", [obs(OLD, { traceId: "running" }), obs(NOW - HOUR, { traceId: "running" }), obs(NOW - 13 * DAY), obs(OLD)]);
    await store.alarm(); // the last one arrived just now
    expect(await stored(store)).toBe(4);
    await move(store);
    expect(await stored(store)).toBe(3);
  });

  it("deletes nothing when a file can't be read back as written, and says so", async () => {
    const { store, TRACES } = make();
    await store.ingest("prj_a", [obs(OLD, { traceId: "a" }), obs(OLD, { traceId: "b" })]);
    TRACES.hooks.beforeGet = (key) => {
      const v = TRACES.files.get(key)!;
      if (key.includes("/a/")) TRACES.files.delete(key);
      else TRACES.files.set(key, new Uint8Array(v.length));
    };
    await move(store);
    expect(await stored(store)).toBe(2);
    expect(alerts.map((a) => a.name)).toEqual(["trace_move_failed"]);

    TRACES.hooks.beforeGet = undefined;
    await move(store);
    expect(await stored(store)).toBe(0);
  });

  it("deletes nothing when the trace changes while it is copied", async () => {
    const { store, TRACES } = make();
    const a = obs(OLD, { traceId: "a" });
    await store.ingest("prj_a", [a]);
    let once = true;
    TRACES.hooks.beforeGet = async () => {
      if (!once) return;
      once = false;
      await store.ingest("prj_a", [{ ...a, output: "newer", ingestedAt: NOW }]);
    };
    await move(store);
    expect(await stored(store)).toBe(1);
    expect((await store.getObservation(a.spanId))!.output).toBe("newer");
    await move(store);
    expect((await store.getObservation(a.spanId, "a"))!.output).toBe("newer");
    expect(await stored(store)).toBe(0);
  });

  it("copies without deleting, and moves only the projects listed", async () => {
    for (const setting of ["copy", "prj_other"]) {
      const { store, TRACES, env } = make({ MOVE_OLD_TRACES: setting });
      await store.ingest("prj_a", [obs(OLD)]);
      await move(store);
      expect([await stored(store), TRACES.files.size]).toEqual([1, 1]);
      env.MOVE_OLD_TRACES = "prj_other,prj_a";
      await move(store);
      expect(await stored(store)).toBe(0);
    }
    const off = make({ MOVE_OLD_TRACES: "off" });
    await off.store.ingest("prj_a", [obs(OLD)]);
    await move(off.store);
    expect([await stored(off.store), off.TRACES.files.size]).toEqual([1, 0]);
  });

  it("removes the search vectors of moved spans, at most 100 at a time, and retries", async () => {
    const calls: string[][] = [];
    let failing = true;
    const VECTORS = {
      deleteByIds: async (ids: string[]) => {
        if (failing) throw new Error("down");
        calls.push(ids);
      },
    };
    const { store } = make({ VECTORS });
    const old = Array.from({ length: 250 }, (_, i) => obs(OLD + i, { traceId: `v${i % 3}` }));
    await store.ingest("prj_a", old);
    await store.markEmbedded(old.map((o) => o.spanId));
    await move(store);
    expect(await stored(store)).toBe(0);
    expect(alerts.map((a) => a.name)).toContain("vector_cleanup_failed");
    failing = false;
    await move(store);
    expect(calls.map((c) => c.length)).toEqual([100, 100, 50]);
  });

  it("reports a file that is lost or damaged later, and still shows the summary", async () => {
    const { store, TRACES } = make();
    const a = obs(OLD, { traceId: "a" });
    await store.ingest("prj_a", [a]);
    await move(store);
    TRACES.files.clear();
    const t = await store.getTrace("a");
    expect(t.trace).toMatchObject({ trace_id: "a", total_cost: 0.5 });
    expect(t.fileError).toMatch(/long-term storage and could not be read.*missing/);
    await expect(store.getObservation(a.spanId, "a")).rejects.toThrow(/could not be read/);
    // A late span must not be counted without knowing what is already there: the upload is retried.
    await expect(store.ingest("prj_a", [obs(OLD, { traceId: "a" })])).rejects.toThrow(/could not be read/);
  });
});

describe("size limit", () => {
  it("moves the oldest days first until the store is small enough, and keeps short ranges right", async () => {
    const { store, state } = make();
    for (let d = 1; d <= 13; d++) await store.ingest("prj_a", Array.from({ length: 10 }, (_, i) => obs(NOW - d * DAY + i * 60_000)));
    Object.defineProperty(state.sql, "databaseSize", { get: () => Number(state.sql.exec("SELECT COUNT(*) AS n FROM observations").one()!.n) * 60e6 });
    const before = await totals(store);
    expect(await stored(store)).toBe(130); // 7.8 GB
    await move(store);
    const left = await stored(store);
    expect(left * 60e6).toBeLessThanOrEqual(6.5e9);
    expect(left).toBeGreaterThan(80);
    expect(await totals(store)).toEqual(before);
    expect(Number((await store.stats()).oldestObservationMs)).toBeGreaterThan(NOW - 13 * DAY);
    // A range that starts mid-hour inside the moved days falls back to whole hours instead of missing spans.
    const from = NOW - 13 * DAY + 5 * 60_000;
    expect((await store.rollups({ from, to: NOW, bucket: "day" })).reduce((s, r) => s + Number(r.observations), 0)).toBe(130);
    expect(store.completeFrom()).toBeGreaterThan(NOW - 13 * DAY);
  });

  it("raises an alert when nothing more can move and the store is still too large", async () => {
    const { store, state } = make();
    await store.ingest("prj_a", [obs(NOW)]);
    state.sql.databaseSize = 8e9;
    await move(store, 0);
    expect(alerts.map((a) => [a.name, a.level])).toEqual([["store_over_limit", "error"]]);
  });
});

describe("spans for a trace that was moved", () => {
  it("ignores repeats, counts changes once, keeps new ones, and moves them too", async () => {
    const { store, TRACES } = make();
    const a = obs(OLD, { traceId: "a" });
    const b = obs(OLD + 1, { traceId: "a", isRoot: false });
    await store.ingest("prj_a", [a, b]);
    await move(store);
    const before = await totals(store);

    expect(await store.ingest("prj_a", [a, b])).toMatchObject({ inserted: 0, updated: 0, unchanged: 2 });
    expect(await store.ingest("prj_a", [{ ...b, output: "stale", ingestedAt: OLD - 1 }])).toMatchObject({ unchanged: 1 });
    expect(await totals(store)).toEqual(before);

    const late = obs(OLD + 2, { traceId: "a", isRoot: false });
    const r = await store.ingest("prj_a", [late, { ...b, output: "changed", totalCost: 0.75, cost: { total: 0.75 }, ingestedAt: NOW }]);
    expect(r).toMatchObject({ inserted: 1, updated: 1 });
    const check = async () => {
      expect((await totals(store)).rollups).toEqual([3, 330, 1.75, 0]);
      const t = await store.getTrace("a");
      expect(t.trace).toMatchObject({ observation_count: 3, total_cost: 1.75, total_tokens: 330 });
      expect(t.observations.map((o) => o.span_id)).toEqual([a.spanId, b.spanId, late.spanId]);
      expect((await store.getObservation(b.spanId, "a"))!.output).toBe("changed");
      expect((await store.getObservation(a.spanId, "a"))!.input).toBe(a.input);
      expect((await store.getObservation(late.spanId, "a"))!.input).toBe(late.input);
    };
    await check();
    await move(store);
    expect(await stored(store)).toBe(0);
    expect(TRACES.files.size).toBe(2);
    await check();
  });

  it("merges a late Langfuse update into the moved span", async () => {
    const { store } = make();
    const a = obs(OLD, { traceId: "a" });
    await store.ingest("prj_a", [a]);
    await move(store);
    await store.applyLangfuseBatch("prj_a", [{ spanId: a.spanId, traceId: "a", fields: { output: "final" } }], [{ traceId: "a", name: "Renamed" }] as never);
    expect(await store.getObservation(a.spanId, "a")).toMatchObject({ output: "final", input: a.input });
    expect((await store.getTrace("a")).trace).toMatchObject({ name: "Renamed", observation_count: 1, total_cost: 0.5 });
    expect((await totals(store)).rollups).toEqual([1, 110, 0.5, 0]);
  });

  it("starts over when the trace moves while its spans are being stored", async () => {
    const { store, TRACES } = make();
    const a = obs(OLD, { traceId: "a" });
    await store.ingest("prj_a", [a]);
    await move(store);
    const late = obs(OLD + 1, { traceId: "a", isRoot: false });
    await store.ingest("prj_a", [late]);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    let once = true;
    TRACES.hooks.beforeGet = async () => {
      if (!once) return;
      once = false;
      await store.alarm();
    };
    expect(await store.ingest("prj_a", [late])).toMatchObject({ unchanged: 1 });
    expect((await totals(store)).rollups).toEqual([2, 220, 1, 0]);
  });

  it("carries on soon after a run that was cut off, and doesn't skip a round it wakes up early for", async () => {
    const { store, state, TRACES } = make();
    await store.ingest("prj_a", [obs(OLD)]);
    vi.setSystemTime(NOW + 2 * HOUR);
    TRACES.hooks.beforeGet = () => {
      TRACES.hooks.beforeGet = undefined;
      expect(state.alarm.at! - Date.now()).toBeLessThanOrEqual(120_000);
    };
    await store.alarm();
    expect(TRACES.hooks.beforeGet).toBeUndefined();
    expect(await stored(store)).toBe(0);
    const due = state.alarm.at!;
    vi.setSystemTime(due - 60_000);
    await store.alarm();
    expect(state.alarm.at! - due).toBeLessThanOrEqual(1_000);
  });
});
