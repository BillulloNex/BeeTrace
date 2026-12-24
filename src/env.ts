import type { QueueMessage } from "./types";
import type { ProjectStore } from "./store/project";

export interface Env {
  DB: D1Database;
  RAW: R2Bucket;
  INGEST_QUEUE: Queue<QueueMessage>;
  PROJECT: DurableObjectNamespace<ProjectStore>;
  AI?: Ai;
  VECTORS?: VectorizeIndex;
  /** Old traces (src/store/trace-files.ts). Must never get an expiry rule. */
  TRACES?: R2Bucket;
  ASSETS?: Fetcher;

  /** Days that spans stay in the project Durable Objects before their trace moves to R2. */
  HOT_DAYS?: string;
  /** Days that search vectors are kept. */
  VECTOR_DAYS?: string;
  /** "off" stops all embedding (new calls and searches), so semantic search is unavailable. */
  EMBEDDINGS?: string;
  EMBED_MODEL?: string;
  EMBED_DIMS?: string;

  /** Langfuse mirror: forward ingest requests for these public keys (comma separated) to MIRROR_BASE_URL. */
  MIRROR_BASE_URL?: string;
  MIRROR_PUBLIC_KEYS?: string;

  /** Sentry-protocol DSN (BeeLogs) that operational alerts go to. Send-only, so not a secret. */
  ALERT_DSN?: string;
  /**
   * Moving old traces to R2: "all", a list of project ids (the others only copy), "copy" (write and
   * compare the files, delete nothing) or "off".
   */
  MOVE_OLD_TRACES?: string;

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
