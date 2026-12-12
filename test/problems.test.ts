import { describe, expect, it } from "vitest";
import { findProblems, normalizeMessage, p95, parseSince, type Signals, type TraceGroup, type TraceStats } from "../src/watch/problems";

const H = 3_600_000;
const now = 1_765_000_000_000;
// Window: last 24 h. Baseline: the 7 days (168 h) before.
const base = { windowFrom: now - 24 * H, windowTo: now, baselineFrom: now - 192 * H };

const stats = (over: Partial<TraceStats> = {}): TraceStats => ({
  traces: 100,
  withErrors: 1,
  emptyOutputs: 0,
  p95DurationMs: 10_000,
  avgCost: 0.01,
  avgTokens: 5000,
  ...over,
});

const group = (window: Partial<TraceStats>, baseline: Partial<TraceStats> = {}): TraceGroup => ({
  name: "chat",
  window: stats(window),
  baseline: stats({ traces: 700, withErrors: 7, ...baseline }),
  sampleSlowTraceId: "slow1",
  sampleEmptyTraceId: "empty1",
  sampleErrorTraceId: "err1",
  lastSeenMs: now - 1000,
});

const signals = (over: Partial<Signals>): Signals => ({ ...base, issues: [], traces: [], unpricedModels: [], ...over });

describe("findProblems", () => {
  it("is quiet when nothing changed", () => {
    expect(findProblems(signals({ traces: [group({})] }))).toEqual([]);
  });

  it("flags a brand new error as high severity with its sample trace", () => {
    const [p] = findProblems(
      signals({
        issues: [
          { level: "ERROR", name: "tool searchKnowledge", message: "timeout after <n> ms", windowCount: 2, baselineCount: 0, firstSeenMs: now - H, lastSeenMs: now - 60_000, sampleTraceId: "t1" },
        ],
      }),
    );
    expect(p).toMatchObject({ kind: "new_error", severity: "high", sampleTraceId: "t1", count: 2 });
    expect(p!.title).toContain("searchKnowledge");
  });

  it("separates rising errors from ongoing ones by hourly rate", () => {
    const issue = { level: "ERROR" as const, name: "llm", message: "rate limited", firstSeenMs: 0, lastSeenMs: now, sampleTraceId: null };
    // 24 in 24h = 1/h vs 7 in 168h ≈ 0.04/h → rising
    expect(findProblems(signals({ issues: [{ ...issue, windowCount: 24, baselineCount: 7 }] }))[0]!.kind).toBe("rising_error");
    // 7 in 24h vs 49 in 168h = same rate → ongoing, low
    expect(findProblems(signals({ issues: [{ ...issue, windowCount: 7, baselineCount: 49 }] }))[0]).toMatchObject({ kind: "ongoing_error", severity: "low" });
  });

  it("reports new warnings but not steady ones", () => {
    const w = { level: "WARNING" as const, name: "step budget", message: "forced answer", firstSeenMs: 0, lastSeenMs: now, sampleTraceId: null };
    expect(findProblems(signals({ issues: [{ ...w, windowCount: 3, baselineCount: 0 }] }))[0]!.kind).toBe("new_warning");
    expect(findProblems(signals({ issues: [{ ...w, windowCount: 3, baselineCount: 21 }] }))).toEqual([]);
  });

  it("catches a rising failure rate", () => {
    const [p] = findProblems(signals({ traces: [group({ withErrors: 30 })] }));
    expect(p).toMatchObject({ kind: "error_rate", severity: "high", sampleTraceId: "err1", count: 30 });
  });

  it("catches answers coming back empty, but not for traces that never have output", () => {
    expect(findProblems(signals({ traces: [group({ emptyOutputs: 12 })] }))[0]).toMatchObject({ kind: "empty_outputs", sampleTraceId: "empty1" });
    expect(findProblems(signals({ traces: [group({ emptyOutputs: 100 }, { emptyOutputs: 700 })] }))).toEqual([]);
  });

  it("catches slower, costlier and heavier traces before they turn into failures", () => {
    expect(findProblems(signals({ traces: [group({ p95DurationMs: 25_000 })] }))[0]).toMatchObject({ kind: "slower", severity: "medium" });
    expect(findProblems(signals({ traces: [group({ avgCost: 0.016 })] }))[0]).toMatchObject({ kind: "costlier", severity: "low" });
    expect(findProblems(signals({ traces: [group({ avgTokens: 9000, avgCost: 0.01 })] }))[0]).toMatchObject({ kind: "heavier" });
  });

  it("does not compare averages on too few traces", () => {
    expect(findProblems(signals({ traces: [group({ traces: 3, p95DurationMs: 90_000, withErrors: 3 })] }))).toEqual([]);
  });

  it("notices traffic that stopped", () => {
    const [p] = findProblems(signals({ traces: [group({ traces: 0, withErrors: 0 })] }));
    expect(p).toMatchObject({ kind: "went_quiet", severity: "medium" });
  });

  it("lists unpriced models and sorts by severity", () => {
    const result = findProblems(
      signals({
        unpricedModels: [{ model: "gemini-x", generations: 40, lastHourMs: now - H }],
        issues: [{ level: "ERROR", name: "a", message: "", windowCount: 1, baselineCount: 0, firstSeenMs: 0, lastSeenMs: now, sampleTraceId: null }],
      }),
    );
    expect(result.map((p) => p.kind)).toEqual(["new_error", "unpriced_model"]);
  });
});

describe("helpers", () => {
  it("normalizes ids and numbers so one cause is one problem", () => {
    expect(normalizeMessage("Timeout after 30012 ms on 0af7651916cd43dd8448eb211c80319c")).toBe("Timeout after <n> ms on <id>");
    expect(normalizeMessage("thread 123e4567-e89b-12d3-a456-426614174000 not found")).toBe("thread <id> not found");
    expect(normalizeMessage("  bad\n  request ")).toBe("bad request");
  });

  it("p95 uses nearest rank", () => {
    expect(p95([])).toBe(0);
    expect(p95([5])).toBe(5);
    expect(p95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
  });

  it("parses relative and absolute times", () => {
    expect(parseSince("24h", now, 1)).toBe(now - 24 * H);
    expect(parseSince("30m", now, 1)).toBe(now - 30 * 60_000);
    expect(parseSince("7d", now, 1)).toBe(now - 168 * H);
    expect(parseSince(undefined, now, H)).toBe(now - H);
    expect(parseSince("2026-12-01T00:00:00Z", now, 1)).toBe(Date.parse("2026-12-01T00:00:00Z"));
    expect(() => parseSince("yesterday", now, 1)).toThrow(/Can't read the time/);
  });
});
