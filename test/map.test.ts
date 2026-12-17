import { describe, expect, it } from "vitest";
import { mapSpan } from "../src/ingest/map";
import { calculateCost, findModel, tokenBuckets } from "../src/pricing/prices";
import type { OtlpSpan } from "../src/otlp/types";

const ctx = { projectId: "p1", rawKey: "raw/x.pb", ingestedAt: 1_764_700_000_000 };
const scope = { name: "com.anthropic.claude_code.tracing", version: "2.1.0", attributes: {} };

function span(attributes: Record<string, unknown>, extra: Partial<OtlpSpan> = {}): OtlpSpan {
  return {
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId: "b7ad6b7169203331",
    parentSpanId: "00f067aa0ba902b7",
    name: "claude_code.llm_request",
    kind: 1,
    startTimeUnixNano: 1_764_700_000_123_456_789n,
    endTimeUnixNano: 1_764_700_002_000_000_000n,
    attributes,
    events: [],
    status: { code: 0, message: "" },
    ...extra,
  };
}

describe("Claude Code spans", () => {
  const usage = { input: 2, output: 90, cache_read_input_tokens: 30045, cache_creation_input_tokens: 10616 };
  const base = {
    "langfuse.observation.type": "generation",
    "langfuse.observation.model.name": "claude-opus-5-5",
    "langfuse.observation.usage_details": JSON.stringify(usage),
    "langfuse.session.id": "sess-1",
    "langfuse.user.id": "someone@example.com",
    "langfuse.trace.name": "claude-code",
    "langfuse.trace.tags": '["cli","repo:x"]',
    ttft_ms: 850,
    speed: "normal",
  };

  it("maps type, model, usage, session, user, tags and timing", () => {
    const o = mapSpan(span(base), { "service.name": "claude-code" }, scope, ctx)!;
    expect(o.type).toBe("GENERATION");
    expect(o.model).toBe("claude-opus-5-5");
    expect(o.usage).toEqual(usage);
    expect(o.totalTokens).toBe(2 + 90 + 30045 + 10616);
    expect(o.sessionId).toBe("sess-1");
    expect(o.userId).toBe("someone@example.com");
    expect(o.traceName).toBe("claude-code");
    expect(o.tags).toEqual(["cli", "repo:x"]);
    expect(o.startTime).toBeCloseTo(1_764_700_000_123.456, 3);
    expect(o.completionStartTime).toBeCloseTo(o.startTime + 850, 3);
    expect(o.isRoot).toBe(false);
    expect(o.serviceName).toBe("claude-code");
  });

  it("prices with the standard tier (Claude Opus 5.5)", () => {
    const o = mapSpan(span(base), {}, scope, ctx)!;
    const expected = 2 * 4e-6 + 90 * 2e-5 + 30045 * 2e-7 + 10616 * 5e-6;
    expect(o.costSource).toBe("calculated");
    expect(o.pricingTier).toBe("Standard");
    expect(o.totalCost).toBeCloseTo(expected, 10);
  });

  it("uses the fast-mode tier when speed=fast", () => {
    const o = mapSpan(span({ ...base, speed: "fast" }), {}, scope, ctx)!;
    expect(o.pricingTier).toBe("Fast mode");
    expect(o.totalCost).toBeGreaterThan(mapSpan(span(base), {}, scope, ctx)!.totalCost);
  });

  it("treats a span without parent as root and reads the Claude Code user prompt", () => {
    const o = mapSpan(
      span({ "langfuse.observation.type": "agent", user_prompt: "fix the bug" }, { parentSpanId: "", name: "claude_code.interaction" }),
      {},
      scope,
      ctx,
    )!;
    expect(o.isRoot).toBe(true);
    expect(o.type).toBe("AGENT");
    expect(o.input).toBe("fix the bug");
  });
});

describe("GenAI semantic conventions and other SDKs", () => {
  it("maps gen_ai.* spans and prices them", () => {
    const o = mapSpan(
      span({
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": "gpt-4o",
        "gen_ai.usage.input_tokens": 100,
        "gen_ai.usage.output_tokens": 50,
        "gen_ai.request.temperature": 0.1,
        "gen_ai.input.messages": JSON.stringify([{ role: "user", content: "hello" }]),
      }),
      {},
      scope,
      ctx,
    )!;
    expect(o.type).toBe("GENERATION");
    expect(o.usage).toEqual({ input: 100, output: 50 });
    expect(o.modelParameters).toMatchObject({ temperature: 0.1 });
    expect(o.totalCost).toBeCloseTo(100 * 2.5e-6 + 50 * 1e-5, 12);
    expect(JSON.parse(o.input!)).toEqual([{ role: "user", content: "hello" }]);
  });

  it("stores cached and reasoning tokens once when GenAI usage counts them inside input/output", () => {
    // Mastra's OTel exporter (Gemini via Vertex): input includes the cache read, output includes thinking.
    const o = mapSpan(
      span({
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": "gemini-3.8-flash",
        "gen_ai.usage.input_tokens": 3000,
        "gen_ai.usage.cache_read.input_tokens": 2000,
        "gen_ai.usage.output_tokens": 158,
        "gen_ai.usage.reasoning.output_tokens": 153,
      }),
      {},
      scope,
      ctx,
    )!;
    expect(o.usage).toEqual({ input: 1000, output: 5, cache_read_input_tokens: 2000, output_reasoning_tokens: 153 });
    expect(o.totalTokens).toBe(3158);
  });

  it("keeps input as is when the AI SDK reports Anthropic's cache-exclusive input", () => {
    const o = mapSpan(
      span({
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": "claude-sonnet-5-5",
        "gen_ai.usage.input_tokens": 7,
        "gen_ai.usage.output_tokens": 445,
        "ai.usage.cachedInputTokens": 16399,
        "ai.response.providerMetadata": JSON.stringify({ anthropic: { usage: { input_tokens: 7, cache_read_input_tokens: 16399 } } }),
      }),
      {},
      scope,
      ctx,
    )!;
    expect(o.usage).toEqual({ input: 7, output: 445, cache_read_input_tokens: 16399 });
  });

  it("rebuilds OpenLLMetry indexed prompts", () => {
    const o = mapSpan(
      span({
        "llm.request.type": "chat",
        "gen_ai.request.model": "gpt-4o",
        "gen_ai.prompt.0.role": "user",
        "gen_ai.prompt.0.content": "what is 2+2",
        "gen_ai.completion.0.role": "assistant",
        "gen_ai.completion.0.content": "4",
        "gen_ai.usage.prompt_tokens": 10,
        "gen_ai.usage.completion_tokens": 1,
      }),
      {},
      scope,
      ctx,
    )!;
    expect(JSON.parse(o.input!)).toEqual([{ role: "user", content: "what is 2+2" }]);
    expect(JSON.parse(o.output!)).toEqual([{ role: "assistant", content: "4" }]);
    expect(o.type).toBe("GENERATION");
  });

  it("prefers provided cost over calculated cost", () => {
    const o = mapSpan(
      span({
        "langfuse.observation.type": "generation",
        "langfuse.observation.model.name": "claude-opus-5-5",
        "langfuse.observation.usage_details": '{"input":1000}',
        "langfuse.observation.cost_details": '{"input":0.5}',
      }),
      {},
      scope,
      ctx,
    )!;
    expect(o.costSource).toBe("provided");
    expect(o.totalCost).toBe(0.5);
  });

  it("marks error status as ERROR level and keeps plain spans as SPAN", () => {
    const o = mapSpan(span({ foo: "bar" }, { status: { code: 2, message: "bad" } }), {}, scope, ctx)!;
    expect(o.type).toBe("SPAN");
    expect(o.level).toBe("ERROR");
    expect(o.statusMessage).toBe("bad");
    expect(o.metadata["attributes.foo"]).toBe("bar");
  });
});

describe("pricing helpers", () => {
  it("matches Bedrock-style and prefixed model names", () => {
    expect(findModel("anthropic/claude-sonnet-5-5")?.modelName).toBe("claude-sonnet-5-5");
    expect(findModel("us.anthropic.claude-sonnet-5-5-v1:0")?.modelName).toBe("claude-sonnet-5-5");
    expect(findModel("not-a-model")).toBeNull();
  });

  it("returns no cost for unknown models", () => {
    expect(calculateCost({ model: "mystery", usage: { input: 10 }, providedCost: null, modelParameters: null, metadata: null })).toEqual({
      cost: {},
      total: 0,
      source: null,
      tier: null,
    });
  });

  it("folds usage keys into canonical buckets without double counting TTL cache writes", () => {
    expect(
      tokenBuckets({
        input: 10,
        output: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 40,
        input_cache_creation_5m: 40,
        output_reasoning_tokens: 3,
      }),
    ).toEqual({ input: 10, output: 5, cacheRead: 100, cacheWrite: 40, reasoning: 3, other: 0, total: 158 });
  });
});

describe("custom model prices", () => {
  const custom = [
    {
      modelName: "gemini-3.8-flash-high",
      matchPattern: "(?i)gemini-3\\.8-flash-high",
      pricingTiers: [{ name: "Standard", isDefault: true, priority: 0, conditions: [], prices: { input: 5e-7, output: 3e-6 } }],
    },
    {
      modelName: "claude-opus-5-5",
      matchPattern: "(?i)^claude-opus-5-5$",
      pricingTiers: [{ name: "Negotiated", isDefault: true, priority: 0, conditions: [], prices: { input: 1e-6, output: 1e-6 } }],
    },
  ];

  it("prices models only a project defines", () => {
    const r = calculateCost({ model: "gemini-3.8-flash-high", usage: { input: 1000, output: 100 }, providedCost: null, modelParameters: null, metadata: null, custom });
    expect(r.total).toBeCloseTo(1000 * 5e-7 + 100 * 3e-6, 12);
  });

  it("lets a project override a built-in price", () => {
    const r = calculateCost({ model: "claude-opus-5-5", usage: { input: 1000, output: 1000 }, providedCost: null, modelParameters: null, metadata: null, custom });
    expect(r.tier).toBe("Negotiated");
    expect(r.total).toBeCloseTo(0.002, 12);
  });
});

describe("fast mode from the Langfuse Claude Code hook", () => {
  it("reads speed from observation metadata for pricing tiers", () => {
    const attrs = {
      "langfuse.observation.type": "generation",
      "langfuse.observation.model.name": "claude-opus-5-5",
      "langfuse.observation.usage_details": '{"input":1000,"output":100}',
    };
    const normal = mapSpan(span({ ...attrs, "langfuse.observation.metadata.speed": "normal" }), {}, scope, ctx)!;
    const fast = mapSpan(span({ ...attrs, "langfuse.observation.metadata.speed": "fast" }), {}, scope, ctx)!;
    expect(normal.pricingTier).toBe("Standard");
    expect(fast.pricingTier).toBe("Fast mode");
    expect(fast.totalCost).toBeGreaterThan(normal.totalCost);
  });
});
