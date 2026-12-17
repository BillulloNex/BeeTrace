import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { countTraceNames, mergeTraceNames, type RunSql } from "../src/store/trace-names";

vi.mock("../src/auth", () => ({
  authenticateProject: async () => null,
  checkPassword: () => false,
  clearSession: () => {},
  createSession: async () => {},
  forgetKey: () => {},
  randomToken: () => "x",
  requireAdmin: async (_c: unknown, next: () => Promise<void>) => next(),
  sha256Hex: async () => "x",
}));

const { api } = await import("../src/api/routes");

function db(rows: [string, string | null, number][]): RunSql {
  const d = new DatabaseSync(":memory:");
  d.exec(`CREATE TABLE traces (trace_id TEXT PRIMARY KEY, name TEXT, start_ms REAL NOT NULL);
          CREATE INDEX traces_start ON traces(start_ms);`);
  const insert = d.prepare(`INSERT INTO traces (trace_id, name, start_ms) VALUES (?, ?, ?)`);
  for (const r of rows) insert.run(...r);
  return (q, ...args) => d.prepare(q).all(...args) as Record<string, unknown>[];
}

describe("countTraceNames", () => {
  it("counts traces in [from, to) per trace name, highest first, with unnamed traces grouped", () => {
    const rows: [string, string | null, number][] = [];
    for (let i = 0; i < 10; i++) rows.push([`bee-${i}`, "Bee", 100 + i]);
    for (let i = 0; i < 8; i++) rows.push([`chat-${i}`, "Chat titles", 120 + i]);
    rows.push(["n1", null, 130], ["n2", "", 131]);
    rows.push(["old", "Bee", 50], ["edge", "Bee", 200]);
    const run = db(rows);
    expect(countTraceNames(run, { from: 100, to: 200, limit: 10 })).toEqual({
      total: 20,
      data: [
        { name: "Bee", count: 10 },
        { name: "Chat titles", count: 8 },
        { name: "(unnamed)", count: 2 },
      ],
    });
    expect(countTraceNames(run, { from: 100, to: 200, limit: 1 })).toEqual({ total: 20, data: [{ name: "Bee", count: 10 }] });
    expect(countTraceNames(run, { from: 300, to: 400, limit: 10 })).toEqual({ total: 0, data: [] });
  });

  it("uses the start_ms index", () => {
    const run = db([]);
    const plan = run(`EXPLAIN QUERY PLAN SELECT name, COUNT(*) FROM traces WHERE start_ms >= ? AND start_ms < ? GROUP BY 1`, 0, 1);
    expect(plan.map((r) => String(r.detail)).join("\n")).toMatch(/traces_start/);
  });
});

describe("mergeTraceNames", () => {
  it("sums totals and per-name counts across projects", () => {
    const merged = mergeTraceNames(
      [
        { total: 12, data: [{ name: "Bee", count: 7 }, { name: "Chat titles", count: 5 }] },
        { total: 6, data: [{ name: "Bee", count: 3 }, { name: "Alpha", count: 3 }] },
      ],
      2,
    );
    expect(merged).toEqual({ total: 18, data: [{ name: "Bee", count: 10 }, { name: "Chat titles", count: 5 }] });
  });
});

describe("GET /api/trace-names", () => {
  it("returns the total, top names and where stored traces begin, for one project", async () => {
    const traceNames = vi.fn(async () => ({ total: 18, data: [{ name: "Bee", count: 10 }, { name: "Chat titles", count: 8 }] }));
    const e = {
      HOT_DAYS: "14",
      DB: {
        prepare: () => ({
          all: async () => ({ results: [{ id: "prj_a", name: "A", created_at: 1 }, { id: "prj_b", name: "B", created_at: 2 }] }),
        }),
      },
      PROJECT: { idFromName: (n: string) => n, get: () => ({ traceNames }) },
    };
    const before = Date.now();
    const res = await api.request("/api/trace-names?projectId=prj_a&from=1000&to=2000&limit=10", {}, e);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: number; data: unknown[]; keptFromMs: number; from: number; to: number };
    expect(body).toMatchObject({ from: 1000, to: 2000, total: 18, data: [{ name: "Bee", count: 10 }, { name: "Chat titles", count: 8 }] });
    expect(body.keptFromMs).toBeGreaterThanOrEqual(before - 14 * 86_400_000);
    expect(body.keptFromMs).toBeLessThanOrEqual(Date.now() - 14 * 86_400_000);
    expect(traceNames).toHaveBeenCalledTimes(1);
    expect(traceNames).toHaveBeenCalledWith({ from: 1000, to: 2000, limit: 10 });
  });
});
