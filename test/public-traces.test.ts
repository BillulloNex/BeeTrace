import { describe, expect, it, vi } from "vitest";

vi.mock("../src/auth", () => ({
  authenticateProject: async (_env: unknown, header: string | undefined) =>
    header === `Basic ${btoa("pk-a:sk-a")}` ? "prj_a" : null,
  checkPassword: () => false,
  clearSession: () => {},
  createSession: async () => {},
  forgetKey: () => {},
  randomToken: () => "x",
  requireAdmin: async () => new Response("no", { status: 401 }),
  sha256Hex: async () => "x",
}));

const { api } = await import("../src/api/routes");

function env() {
  const listTraces = vi.fn(async () => [
    {
      trace_id: "t1",
      name: "Claude Code Turn",
      start_ms: Date.parse("2026-12-16T17:16:52.972Z"),
      session_id: "s1",
      user_id: null,
      environment: "default",
      total_tokens: 13155048,
      total_cost: 3.85,
      observation_count: 369,
      generation_count: 120,
      error_count: 6,
    },
  ]);
  const e = {
    PROJECT: { idFromName: (n: string) => n, get: (id: string) => (id === "prj_a" ? { listTraces } : null) },
  };
  return { e, listTraces };
}

describe("GET /api/public/traces", () => {
  it("rejects requests without the project's keys", async () => {
    const { e } = env();
    const res = await api.request("/api/public/traces?sessionId=s1", { headers: { authorization: `Basic ${btoa("pk-a:wrong")}` } }, e);
    expect(res.status).toBe(401);
  });

  it("lists the key's own traces for a session with token totals", async () => {
    const { e, listTraces } = env();
    const res = await api.request(
      "/api/public/traces?sessionId=s1&limit=9999&fromTimestamp=2026-12-10T00:00:00Z",
      { headers: { authorization: `Basic ${btoa("pk-a:sk-a")}` } },
      e,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown>[]; meta: { limit: number } };
    expect(listTraces).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1", limit: 500, from: Date.parse("2026-12-10T00:00:00Z") }),
    );
    expect(body.meta.limit).toBe(500);
    expect(body.data[0]).toMatchObject({ id: "t1", sessionId: "s1", totalTokens: 13155048, observationCount: 369, timestamp: "2026-12-16T17:16:52.972Z" });
  });

  it("rejects malformed timestamps", async () => {
    const { e } = env();
    const res = await api.request("/api/public/traces?fromTimestamp=yesterday", { headers: { authorization: `Basic ${btoa("pk-a:sk-a")}` } }, e);
    expect(res.status).toBe(400);
  });
});
