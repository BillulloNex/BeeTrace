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

function make(env: Record<string, unknown> = {}, state = fakeState()) {
  return { store: new ProjectStore(state as never, { HOT_DAYS: "14", ...env } as never), state };
}
const totals = async (s: InstanceType<typeof ProjectStore>) =>
  (await s.rollups({ from: 0, to: NOW + DAY, bucket: "day" })).reduce<{ n: number; cost: number }>(
    (a, r) => ({ n: a.n + Number(r.observations), cost: a.cost + Number(r.cost) }),
    { n: 0, cost: 0 },
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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

describe("lost-upload search", () => {
  it("leaves out uploads whose spans may have moved to R2", async () => {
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
