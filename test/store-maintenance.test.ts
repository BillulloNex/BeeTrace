import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Observation } from "../src/types";
import { fakeState } from "./fake-do";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
const { ProjectStore } = await import("../src/store/project");
const { reconcileUploads } = await import("../src/ingest/reconcile");

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-22T12:00:00Z");

let n = 0;
function obs(startTime: number, over: Partial<Observation> = {}): Observation {
  n++;
  return {
    projectId: "prj", traceId: `t${n}`, spanId: `s${n}`, parentSpanId: null, name: "chat", type: "GENERATION",
    startTime, endTime: startTime + 1000, completionStartTime: null, environment: "default", release: null, version: null,
    traceName: null, userId: "alice", sessionId: null, tags: [], level: "DEFAULT", statusMessage: null, model: "m",
    modelParameters: null, usage: { input: 100, output: 10 }, cost: { total: 0.5 }, costSource: "provided", pricingTier: null,
    totalTokens: 110, totalCost: 0.5, input: "in", output: "out", traceInput: null, traceOutput: null, metadata: {},
    serviceName: null, scopeName: null, sdkName: null, isRoot: true, rawKey: "raw/k", ingestedAt: startTime, ...over,
  };
}

type Archived = Record<string, unknown>;
function make(env: Record<string, unknown> = {}, state = fakeState()) {
  const archived: Archived[] = [];
  const ARCHIVE = { send: vi.fn(async (r: Archived[]) => void archived.push(...r)) };
  const e: Record<string, unknown> = { HOT_DAYS: "14", ...env };
  if (e.ARCHIVE === true) e.ARCHIVE = ARCHIVE;
  return { store: new ProjectStore(state as never, e as never), state, archived, ARCHIVE, env: e };
}
const totals = async (s: InstanceType<typeof ProjectStore>) =>
  (await s.rollups({ from: 0, to: NOW + DAY, bucket: "day" })).reduce<{ n: number; cost: number }>(
    (a, r) => ({ n: a.n + Number(r.observations), cost: a.cost + Number(r.cost) }),
    { n: 0, cost: 0 },
  );
const spanCount = async (s: InstanceType<typeof ProjectStore>) => Number((await s.stats()).observations);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("cleanup", () => {
  it("deletes nothing unless RETENTION_DELETE is on", async () => {
    const { store } = make();
    await store.ingest("prj", [obs(NOW - 20 * DAY), obs(NOW - DAY)]);
    await store.alarm();
    expect(await spanCount(store)).toBe(2);
  });

  it("deletes only spans and traces older than the hot window, and keeps usage totals", async () => {
    const { store } = make({ RETENTION_DELETE: "on" });
    const old = Array.from({ length: 1200 }, () => obs(NOW - 15 * DAY));
    const kept = [obs(NOW - 14 * DAY + 1000), obs(NOW - DAY)];
    // A long trace with one expired and one recent span keeps its trace row.
    const long = [obs(NOW - 15 * DAY, { traceId: "long" }), obs(NOW - DAY, { traceId: "long" })];
    for (const part of [old.slice(0, 600), old.slice(600), kept, long]) await store.ingest("prj", part);
    const before = await totals(store);
    await store.alarm();
    expect(await spanCount(store)).toBe(3);
    expect((await store.listTraces({ limit: 500 })).map((t) => t.trace_id).sort()).toEqual([...kept.map((k) => k.traceId), "long"].sort());
    expect(await store.search("chat", 50)).toHaveLength(3);
    expect(await totals(store)).toEqual(before);
    expect(before.n).toBe(1204);
  });

  it("still deletes spans when Vectorize fails, never throws, and retries the vectors later", async () => {
    const calls: string[][] = [];
    let failing = true;
    const VECTORS = {
      deleteByIds: vi.fn(async (ids: string[]) => {
        if (failing) throw new Error("too many ids");
        calls.push(ids);
      }),
    };
    const { store, state } = make({ RETENTION_DELETE: "on", VECTORS });
    const old = Array.from({ length: 250 }, () => obs(NOW - 15 * DAY));
    await store.ingest("prj", old);
    await store.markEmbedded(old.map((o) => o.spanId));
    state.alarm.at = null;
    await expect(store.alarm()).resolves.toBeUndefined();
    expect(await spanCount(store)).toBe(0);
    expect(state.alarm.at).toBeGreaterThan(NOW);

    failing = false;
    vi.setSystemTime(NOW + 7 * 3_600_000);
    await store.alarm();
    expect(calls.map((c) => c.length)).toEqual([100, 100, 50]);
    expect(new Set(calls.flat())).toEqual(new Set(old.map((o) => `prj:${o.spanId}`)));
  });
});

describe("archive", () => {
  it("backfills what was stored before it was on, then archives new and changed spans from both ingest paths", async () => {
    const state = fakeState();
    const off = make({}, state);
    const big = "x".repeat(5000); // stored gzipped
    await off.store.ingest("prj", [obs(NOW - 2 * DAY, { spanId: "old1", input: big }), obs(NOW - DAY, { spanId: "old2" })]);

    const { store, archived } = make({ ARCHIVE: true }, state);
    await store.alarm();
    expect(archived.map((r) => r.span_id)).toEqual(["old1", "old2"]);
    expect(archived[0]!.input).toBe(big);
    expect(await store.archiveStatus()).toMatchObject({ enabled: true, pending: 0 });

    await store.ingest("prj", [obs(NOW, { spanId: "new" })]);
    await store.applyLangfuseBatch("prj", [{ spanId: "lf", traceId: "lt", fields: { name: "x", startTime: NOW, output: "hello" } }], []);
    await store.alarm();
    expect(archived.slice(2).map((r) => [r.span_id, r.output])).toEqual([["new", "out"], ["lf", "hello"]]);

    await store.alarm();
    expect(archived).toHaveLength(4); // nothing is sent twice without a change
    await store.applyLangfuseBatch("prj", [{ spanId: "lf", traceId: "lt", fields: { output: "changed" } }], []);
    await store.alarm();
    expect(archived.slice(4).map((r) => [r.span_id, r.output])).toEqual([["lf", "changed"]]);
  });

  it("never deletes a span the archive hasn't confirmed", async () => {
    const { store, ARCHIVE, state, env } = make({ ARCHIVE: true, RETENTION_DELETE: "on" });
    ARCHIVE.send.mockRejectedValue(new Error("pipeline down"));
    await store.ingest("prj", [obs(NOW - 20 * DAY), obs(NOW - 20 * DAY)]);
    await store.alarm();
    expect(await spanCount(store)).toBe(2);

    // Losing the binding must not turn into deleting without an archive.
    delete env.ARCHIVE;
    vi.setSystemTime(NOW + 7 * 3_600_000);
    await store.alarm();
    expect(await spanCount(store)).toBe(2);

    ARCHIVE.send.mockResolvedValue(undefined);
    env.ARCHIVE = ARCHIVE;
    vi.setSystemTime(NOW + 14 * 3_600_000);
    await store.alarm();
    expect(await spanCount(store)).toBe(0);
    expect(state.alarm.at).not.toBeNull();
  });

  it("keeps a span queued when it changes while being sent", async () => {
    const { store, ARCHIVE, archived } = make({ ARCHIVE: true });
    const o = obs(NOW, { spanId: "s" });
    await store.ingest("prj", [o]);
    ARCHIVE.send.mockImplementationOnce(async (r) => {
      archived.push(...r);
      await store.ingest("prj", [{ ...o, output: "later", ingestedAt: NOW + 1 }]);
    });
    await store.alarm();
    expect(archived.map((r) => r.output)).toEqual(["out", "later"]);
  });

  it("cuts a record that would not fit in one request, by bytes", async () => {
    const { store, archived } = make({ ARCHIVE: true });
    await store.ingest("prj", [obs(NOW, { input: "漢".repeat(1_000_000), output: "漢".repeat(1_000_000) })]);
    await store.alarm();
    expect(archived[0]!.io_truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(archived)).length).toBeLessThan(5_000_000);
  });
});

describe("reprice", () => {
  it("prices only $0 calls of the given models, once, and moves totals by the added cost", async () => {
    const { store } = make();
    const unpriced = { cost: {}, costSource: null, totalCost: 0, usage: { input: 1_000_000 }, totalTokens: 1_000_000 };
    await store.ingest("prj", [
      obs(NOW, { spanId: "a", traceId: "ta", model: "claude-opus-5-6", ...unpriced }),
      obs(NOW, { spanId: "fast", traceId: "ta", model: "claude-opus-5-6", modelParameters: { speed: "fast" }, ...unpriced }),
      obs(NOW, { spanId: "b", model: "claude-opus-5-5", ...unpriced }),
      obs(NOW, { spanId: "c", model: "claude-opus-5-6" }),
    ]);
    const before = await totals(store);
    const r = await store.reprice(["claude-opus-5-6"]);
    expect(r).toMatchObject({ candidates: 2, repriced: 2, stillUnpriced: 0 });
    const a = Number((await store.getObservation("a"))!.total_cost);
    const fast = Number((await store.getObservation("fast"))!.total_cost);
    expect(a).toBeGreaterThan(0);
    expect(fast).toBeCloseTo(2 * a);
    const after = await totals(store);
    expect(after.n).toBe(before.n);
    expect(after.cost - before.cost).toBeCloseTo(a + fast);
    expect(Number((await store.getTrace("ta")).trace!.total_cost)).toBeCloseTo(a + fast);
    expect(Number((await store.getObservation("b"))!.total_cost)).toBe(0);
    expect((await store.reprice(["claude-opus-5-6"])).repriced).toBe(0);
  });
});

describe("replays", () => {
  it("does not let an older delivery overwrite a newer version of a span", async () => {
    const { store } = make();
    const o = obs(NOW, { spanId: "s", ingestedAt: 2000, output: "new" });
    await store.ingest("prj", [o]);
    expect(await store.ingest("prj", [{ ...o, ingestedAt: 1000, output: "old" }])).toMatchObject({ unchanged: 1, updated: 0 });
    expect((await store.getObservation("s"))!.output).toBe("new");
    expect(await store.ingest("prj", [{ ...o, ingestedAt: 3000, output: "newer" }])).toMatchObject({ updated: 1 });
  });
});

describe("double counts", () => {
  it("corrects totals of expired spans that were ingested again, and only those", async () => {
    const { store, env } = make({ RETENTION_DELETE: "on" });
    const old = NOW - 15 * DAY;
    const expired = [obs(old), obs(old + 1), obs(old + 2, { traceId: "long" })];
    await store.ingest("prj", [...expired, obs(NOW - DAY, { traceId: "long" })]);
    const lost = obs(old, { model: "other" });
    const before = await totals(store);
    await store.alarm();
    expect(await spanCount(store)).toBe(1);
    env.RETENTION_DELETE = "off";
    const oldest = Number((await store.stats()).oldestObservationMs);

    // The same spans again, now at another price, and one that had never arrived.
    await store.ingest("prj", [...expired.map((o) => ({ ...o, totalCost: 0.7, cost: { total: 0.7 } })), lost]);
    expect((await totals(store)).n).toBe(before.n + 4);

    expect(await store.removeDoubleCounts(oldest)).toMatchObject({ returned: 4, corrected: 3, leftAlone: 1 });
    const after = await totals(store);
    expect(after.n).toBe(before.n + 1);
    expect(after.cost).toBeCloseTo(before.cost + 0.5);
    expect(await spanCount(store)).toBe(5);
    expect((await store.listTraces({ limit: 10 })).find((t) => t.trace_id === "long")).toMatchObject({ observation_count: 2 });

    expect(await store.removeDoubleCounts(oldest)).toMatchObject({ corrected: 0, leftAlone: 4 });
    expect(await totals(store)).toEqual(after);
  });

  it("the lost-upload search leaves out uploads cleanup may have expired", async () => {
    const key = (t: number) => `raw/${new Date(t).toISOString().slice(0, 13).replace(/[-T]/g, "/")}/prj/${t}-abc.pb`;
    const all = [key(NOW - 14 * DAY), key(NOW - 5 * DAY)];
    const send = vi.fn(async (_m: { key: string }) => {});
    const env = {
      HOT_DAYS: "14",
      PROJECT: { idFromName: (s: string) => s, get: () => ({ rawKeys: async () => ({ keys: [], next: null }) }) },
      RAW: {
        list: async ({ prefix }: { prefix: string }) => ({ objects: all.filter((k) => k.startsWith(prefix)).map((k) => ({ key: k, size: 1 })), truncated: false }),
        head: async () => ({}),
      },
      INGEST_QUEUE: { send },
    };
    const r = await reconcileUploads(env as never, { kind: "reconcile", projectId: "prj", from: NOW - 20 * DAY, to: NOW });
    expect(r).toMatchObject({ uploads: 1, missing: 1, queued: 1 });
    expect(send.mock.calls[0]![0].key).toBe(all[1]);
  });
});
