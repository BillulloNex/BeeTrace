import { describe, expect, it } from "vitest";
import prices from "../src/pricing/model-prices.json";
import { calculateCost } from "../src/pricing/prices";
import { defaultPattern, expandPrices, extraPrices, summarizePrices, validatePattern } from "../src/pricing/simple";

describe("built-in price list", () => {
  it("is a non-trivial list whose patterns all compile in JS", () => {
    expect(prices.length).toBeGreaterThan(100);
    for (const m of prices) {
      expect(validatePattern(m.matchPattern), m.modelName).toBeNull();
      expect(m.pricingTiers.some((t) => t.isDefault), m.modelName).toBe(true);
    }
  });
});

describe("current Claude models", () => {
  it.each(["claude-opus-5-6", "claude-sonnet-5-6"])("%s has a price", (model) => {
    const usage = { input: 1000, output: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200 };
    const r = calculateCost({ model, usage, providedCost: null, modelParameters: null, metadata: null });
    expect(r.source).toBe("calculated");
    // Every usage key is priced, not just some of them.
    expect(Object.keys(r.cost).sort()).toEqual([...Object.keys(usage), "total"].sort());
    expect(r.total).toBeGreaterThan(0);
  });
});

describe("simple prices", () => {
  it("expands the four prices to every usage alias and reads them back", () => {
    const map = expandPrices({ input: 1e-6, output: 5e-6, cache_read: 1e-7, cache_write: 1.25e-6 }, { web_search_requests: 0.01 });
    expect(map.input_tokens).toBe(1e-6);
    expect(map.completion_tokens).toBe(5e-6);
    expect(map.input_cache_read).toBe(1e-7);
    expect(map.cache_creation_input_tokens).toBe(1.25e-6);
    expect(summarizePrices(map)).toEqual({ input: 1e-6, output: 5e-6, cache_read: 1e-7, cache_write: 1.25e-6 });
    expect(extraPrices(map)).toEqual({ web_search_requests: 0.01 });
  });

  it("prices Claude Code and OpenAI-style usage keys with the same custom model", () => {
    const custom = [
      {
        modelName: "gemini-4-hydrogen",
        matchPattern: "(?i)^gemini-4-hydrogen(-.*)?$",
        pricingTiers: [
          { name: "Standard", isDefault: true, priority: 0, conditions: [], prices: expandPrices({ input: 2e-6, output: 1e-5, cache_read: 2e-7 }) },
        ],
      },
    ];
    const a = calculateCost({ model: "gemini-4-hydrogen-high", usage: { input: 1000, output: 100, cache_read: 5000 }, providedCost: null, modelParameters: null, metadata: null, custom });
    const b = calculateCost({ model: "gemini-4-hydrogen-low", usage: { prompt_tokens: 1000, completion_tokens: 100, cached_tokens: 5000 }, providedCost: null, modelParameters: null, metadata: null, custom });
    expect(a.total).toBeCloseTo(1000 * 2e-6 + 100 * 1e-5 + 5000 * 2e-7, 12);
    expect(b.total).toBeCloseTo(a.total, 12);
  });

  it("escapes model names in the default pattern and rejects bad patterns", () => {
    expect(defaultPattern("anthropic/claude-x.1")).toBe("(?i)^anthropic/claude-x\\.1$");
    expect(validatePattern("(?i)^ok$")).toBeNull();
    expect(validatePattern("(?i)^(broken$")).not.toBeNull();
  });
});
