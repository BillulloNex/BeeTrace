import { describe, expect, it, vi } from "vitest";
import { embedAndIndex, embedTexts, semanticSearch } from "../src/search/vectors";

const items = [{ spanId: "s1", traceId: "t1", type: "GENERATION", model: null, startTime: 0, text: "honey" }] as never;

function setup(EMBEDDINGS?: string) {
  const run = vi.fn(async () => ({ data: [[1, 2]] }));
  const upsert = vi.fn(async () => ({}));
  const query = vi.fn(async () => ({ matches: [] }));
  return { run, upsert, query, env: { AI: { run }, VECTORS: { upsert, query }, EMBED_DIMS: "2", EMBEDDINGS } as never };
}

describe("EMBEDDINGS switch", () => {
  it("never calls Workers AI when off", async () => {
    const { env, run, upsert, query } = setup("off");
    expect(await embedAndIndex(env, "p", items)).toEqual([]);
    expect(await semanticSearch(env, "honey", {})).toEqual([]);
    await expect(embedTexts(env, ["honey"], "query")).rejects.toThrow("turned off");
    expect(run).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("embeds when on", async () => {
    const { env, run, upsert } = setup("on");
    expect(await embedAndIndex(env, "p", items)).toEqual(["s1"]);
    expect(run).toHaveBeenCalledOnce();
    expect(upsert).toHaveBeenCalledOnce();
  });
});
