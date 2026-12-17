import { describe, expect, it, vi } from "vitest";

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

const { api, orderProjects } = await import("../src/api/routes");

const HOUR = 3_600_000;

describe("orderProjects", () => {
  it("puts the most recently active first, then idle projects by creation, ties by name ignoring case", () => {
    const now = Date.parse("2026-12-16T12:00:00Z");
    const ordered = orderProjects([
      { name: "Zeta", created_at: now - 900 * HOUR, last_activity_ms: now - 5 * HOUR },
      { name: "idle-old", created_at: now - 800 * HOUR, last_activity_ms: null },
      { name: "t3code", created_at: now - 700 * HOUR, last_activity_ms: now - HOUR },
      { name: "Beta", created_at: now - 10 * HOUR, last_activity_ms: null },
      { name: "alpha", created_at: now - 10 * HOUR, last_activity_ms: null },
      { name: "chat.beenex.company", created_at: now - 600 * HOUR, last_activity_ms: now - 5 * HOUR },
    ]);
    expect(ordered.map((p) => p.name)).toEqual(["t3code", "chat.beenex.company", "Zeta", "alpha", "Beta", "idle-old"]);
  });
});

describe("GET /api/projects", () => {
  it("orders by each project's last activity from its Durable Object stats", async () => {
    const projects = [
      { id: "prj_a", name: "Alpha", created_at: 1 },
      { id: "prj_b", name: "beta", created_at: 2 },
      { id: "prj_c", name: "Gamma", created_at: 3 },
    ];
    const last: Record<string, number | null> = { prj_a: 100, prj_b: 500, prj_c: null };
    const e = {
      DB: {
        prepare: (sql: string) => ({
          all: async () => ({ results: sql.includes("FROM projects") ? projects : [] }),
        }),
      },
      PROJECT: {
        idFromName: (n: string) => n,
        get: (id: string) => ({ stats: async () => ({ projectId: id, traces: 0, lastActivityMs: last[id] }) }),
      },
    };
    const res = await api.request("/api/projects", {}, e);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { id: string; last_activity_ms: number | null }[] };
    expect(body.data.map((p) => [p.id, p.last_activity_ms])).toEqual([
      ["prj_b", 500],
      ["prj_a", 100],
      ["prj_c", null],
    ]);
  });
});
