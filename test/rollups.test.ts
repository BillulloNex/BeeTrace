import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Observation } from "../src/types";

// Run the real ProjectStore on Node's SQLite: a tiny stand-in for the Durable Object runtime.
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const { ProjectStore } = await import("../src/store/project");

function fakeState() {
  const db = new DatabaseSync(":memory:");
  const cursor = (rows: Record<string, unknown>[]) => ({
    toArray: () => rows,
    one: () => rows[0],
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  });
  const sql = {
    exec(query: string, ...binds: unknown[]) {
      if (binds.length === 0 && /;\s*\S/.test(query.trim().replace(/;\s*$/, ""))) {
        db.exec(query);
        return cursor([]);
      }
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|WITH)/i.test(query)) return cursor(stmt.all(...(binds as never[])) as Record<string, unknown>[]);
      stmt.run(...(binds as never[]));
      return cursor([]);
    },
  };
  return {
    storage: {
      sql,
      transactionSync: <T>(fn: () => T) => fn(),
      getAlarm: async () => 1,
      setAlarm: async () => {},
    },
    blockConcurrencyWhile: (fn: () => unknown) => fn(),
  };
}

const MIN = 60_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-16T22:31:20Z");

let n = 0;
function gen(startTime: number, over: Partial<Observation> = {}): Observation {
  n++;
  return {
    projectId: "prj",
    traceId: `t${n}`,
    spanId: `s${n}`,
    parentSpanId: null,
    name: "chat",
    type: "GENERATION",
    startTime,
    endTime: startTime + 1000,
    completionStartTime: null,
    environment: "default",
    release: null,
    version: null,
    traceName: null,
    userId: "alice",
    sessionId: null,
    tags: [],
    level: "DEFAULT",
    statusMessage: null,
    model: "claude-opus",
    modelParameters: null,
    usage: { input: 100, output: 10 },
    cost: { total: 0.5 },
    costSource: "provided",
    pricingTier: null,
    totalTokens: 110,
    totalCost: 0.5,
    input: null,
    output: null,
    traceInput: null,
    traceOutput: null,
    metadata: {},
    serviceName: null,
    scopeName: null,
    sdkName: null,
    isRoot: true,
    rawKey: "test",
    ingestedAt: startTime,
    ...over,
  };
}

async function storeWith(starts: number[]) {
  const store = new ProjectStore(fakeState() as never, { HOT_DAYS: "14" } as never);
  await store.ingest("prj", starts.map((t) => gen(t)));
  return store;
}

const sum = (rows: Record<string, unknown>[], f: string) => rows.reduce((s, r) => s + Number(r[f]), 0);

describe("ProjectStore.rollups with sub-hour buckets", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("counts only the 5 minutes asked for, in one-minute buckets", async () => {
    const to = Math.ceil(NOW / MIN) * MIN; // 22:32
    const from = to - 5 * MIN; // 22:27
    const store = await storeWith([from - 1, from, from + 30_000, from + 2 * MIN + 5, to - 1, to, NOW - 20 * MIN]);
    const rows = await store.rollups({ from, to, bucket: "minute", groupBy: "model" });
    expect(sum(rows, "observations")).toBe(4);
    expect(sum(rows, "cost")).toBeCloseTo(2);
    expect(sum(rows, "input_tokens")).toBe(400);
    expect(rows.map((r) => [Number(r.bucket) - from, Number(r.observations)])).toEqual([
      [0, 2],
      [2 * MIN, 1],
      [4 * MIN, 1],
    ]);
    expect(rows.every((r) => r.key === "claude-opus")).toBe(true);
  });

  it("groups into five-minute buckets aligned to the clock", async () => {
    const to = Math.ceil(NOW / MIN) * MIN;
    const from = to - 3 * HOUR; // 19:32
    const store = await storeWith([from + MIN, from + 4 * MIN, to - MIN]);
    const rows = await store.rollups({ from, to, bucket: "5min" });
    // 19:33 and 19:36 fall in the 19:30 and 19:35 buckets; 22:31 in the 22:30 bucket.
    expect(rows.map((r) => new Date(Number(r.bucket)).toISOString().slice(11, 16))).toEqual(["19:30", "19:35", "22:30"]);
    expect(sum(rows, "observations")).toBe(3);
  });

  it("hour buckets still match the hourly rollups plus the exact partial edges", async () => {
    const to = Math.ceil(NOW / MIN) * MIN;
    const from = to - 24 * HOUR;
    const store = await storeWith([from - MIN, from + MIN, from + 5 * HOUR, to - MIN, to + MIN]);
    const rows = await store.rollups({ from, to, bucket: "hour" });
    expect(sum(rows, "observations")).toBe(3);
  });
});

describe("ProjectStore.dimTop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("counts a short range exactly instead of whole days", async () => {
    const to = Math.ceil(NOW / MIN) * MIN;
    const from = to - 5 * MIN;
    const store = await storeWith([from + MIN, from + 2 * MIN, NOW - 3 * HOUR]);
    const [alice] = await store.dimTop({ from, to, dim: "user" });
    expect(alice).toMatchObject({ value: "alice", observations: 2, generations: 2, total_tokens: 220 });
    expect(Number(alice!.cost)).toBeCloseTo(1);
    // A long range still reads the daily rollups (all three, same UTC day).
    const [week] = await store.dimTop({ from: to - 7 * 24 * HOUR, to, dim: "user" });
    expect(week).toMatchObject({ value: "alice", observations: 3 });
  });
});
