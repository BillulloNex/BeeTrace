/**
 * Semantic search over LLM calls with Workers AI embeddings + Vectorize.
 * Vector ids are `${projectId}:${spanId}`; metadata carries project, trace, type, model and day
 * so searches can be filtered without a second lookup.
 */
import { intVar, type Env } from "../env";
import type { EmbedCandidate } from "../store/project";

const DEFAULT_MODEL = "@cf/google/embeddinggemma-2";
const BATCH = 32;

/** Whether calls are embedded and semantic search works. */
export const semanticSearchOn = (env: Env): boolean => env.EMBEDDINGS !== "off" && Boolean(env.AI && env.VECTORS);

function extractVectors(result: unknown): number[][] {
  const r = result as Record<string, unknown> | null;
  const data = (r?.data ?? r?.embeddings ?? r?.result) as unknown;
  if (Array.isArray(data) && Array.isArray(data[0])) return data as number[][];
  if (Array.isArray(data) && data.length > 0 && typeof data[0] === "object" && data[0] && "embedding" in data[0]) {
    return [...(data as { embedding: number[]; index?: number }[])]
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((d) => d.embedding);
  }
  throw new Error("unexpected embedding response shape");
}

/** EmbeddingGemma expects task prefixes; queries and documents use different ones. */
function withTaskPrefix(text: string, kind: "document" | "query"): string {
  return kind === "query" ? `task: search result | query: ${text}` : `title: none | text: ${text}`;
}

export async function embedTexts(env: Env, texts: string[], kind: "document" | "query"): Promise<number[][]> {
  if (env.EMBEDDINGS === "off") throw new Error("embeddings are turned off");
  if (!env.AI) throw new Error("AI binding missing");
  const model = env.EMBED_MODEL || DEFAULT_MODEL;
  const dims = intVar(env.EMBED_DIMS, 256);
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH).map((t) => withTaskPrefix(t, kind));
    const result = await env.AI.run(model as keyof AiModels, { input: batch, dimensions: dims } as never);
    const vectors = extractVectors(result);
    if (vectors.length !== batch.length) throw new Error(`embedding count mismatch: ${vectors.length} != ${batch.length}`);
    for (const v of vectors) {
      if (v.length !== dims) throw new Error(`embedding has ${v.length} dims, expected ${dims}`);
      out.push(v);
    }
  }
  return out;
}

export async function embedAndIndex(env: Env, projectId: string, items: EmbedCandidate[]): Promise<string[]> {
  if (!env.VECTORS || !semanticSearchOn(env) || items.length === 0) return [];
  const vectors = await embedTexts(
    env,
    items.map((i) => i.text),
    "document",
  );
  const records: VectorizeVector[] = items.map((item, idx) => ({
    id: `${projectId}:${item.spanId}`,
    values: vectors[idx]!,
    metadata: {
      project: projectId,
      trace: item.traceId,
      type: item.type,
      model: item.model ?? "",
      day: Math.floor(item.startTime / 86_400_000),
    },
  }));
  for (let i = 0; i < records.length; i += 500) await env.VECTORS.upsert(records.slice(i, i + 500));
  return items.map((i) => i.spanId);
}

export interface SemanticHit {
  projectId: string;
  spanId: string;
  traceId: string;
  score: number;
}

export async function semanticSearch(
  env: Env,
  query: string,
  opts: { projectId?: string; excludeProjectIds?: string[]; topK?: number; sinceDay?: number },
): Promise<SemanticHit[]> {
  if (!env.VECTORS || !semanticSearchOn(env)) return [];
  const [vector] = await embedTexts(env, [query], "query");
  const filter: VectorizeVectorMetadataFilter = {};
  const excluded = opts.projectId ? [] : (opts.excludeProjectIds ?? []);
  // Vectorize accepts filters up to 2 KB; past that, excluded projects are only dropped below.
  const excludeInQuery = excluded.length > 0 && JSON.stringify(excluded).length < 1800;
  if (opts.projectId) filter.project = opts.projectId;
  else if (excludeInQuery) filter.project = { $nin: excluded };
  if (opts.sinceDay !== undefined) filter.day = { $gte: opts.sinceDay };
  const res = await env.VECTORS.query(vector!, {
    topK: excluded.length > 0 && !excludeInQuery ? 50 : Math.min(opts.topK ?? 20, 50),
    returnMetadata: "all",
    filter: Object.keys(filter).length ? filter : undefined,
  });
  const hits = res.matches.map((m) => {
    const sep = m.id.indexOf(":");
    return {
      projectId: String(m.metadata?.project ?? m.id.slice(0, sep)),
      spanId: m.id.slice(sep + 1),
      traceId: String(m.metadata?.trace ?? ""),
      score: m.score,
    };
  });
  return hits.filter((h) => !excluded.includes(h.projectId)).slice(0, opts.topK ?? 20);
}
