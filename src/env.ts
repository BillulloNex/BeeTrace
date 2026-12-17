import type { IngestMessage } from "./types";
import type { ProjectStore } from "./store/project";

/** Minimal Pipelines stream binding surface (Basin Pipelines). */
export interface PipelineBinding {
  send(records: Record<string, unknown>[]): Promise<void>;
}

export interface Env {
  DB: D1Database;
  RAW: R2Bucket;
  INGEST_QUEUE: Queue<IngestMessage>;
  PROJECT: DurableObjectNamespace<ProjectStore>;
  AI?: Ai;
  VECTORS?: VectorizeIndex;
  ARCHIVE?: PipelineBinding;
  ASSETS?: Fetcher;

  /** Days of full traces kept in the project Durable Objects (rollups are kept forever). */
  HOT_DAYS?: string;
  /** Days that search vectors are kept. */
  VECTOR_DAYS?: string;
  EMBED_MODEL?: string;
  EMBED_DIMS?: string;

  /** Langfuse mirror: forward ingest requests for these public keys (comma separated) to MIRROR_BASE_URL. */
  MIRROR_BASE_URL?: string;
  MIRROR_PUBLIC_KEYS?: string;

  /** Secrets */
  ADMIN_PASSWORD?: string;
  /** Langfuse SALT, only needed to accept API keys imported from a Langfuse instance. */
  LANGFUSE_SALT?: string;
  /** Anthropic Admin API key (Console orgs) or read:analytics key (Enterprise) for org usage sync. */
  ANTHROPIC_ADMIN_KEY?: string;
}

export function intVar(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
