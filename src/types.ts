export type ObservationType =
  | "SPAN"
  | "GENERATION"
  | "EVENT"
  | "AGENT"
  | "TOOL"
  | "CHAIN"
  | "RETRIEVER"
  | "EVALUATOR"
  | "EMBEDDING"
  | "GUARDRAIL";

export const OBSERVATION_TYPES: ReadonlySet<string> = new Set<ObservationType>([
  "SPAN",
  "GENERATION",
  "EVENT",
  "AGENT",
  "TOOL",
  "CHAIN",
  "RETRIEVER",
  "EVALUATOR",
  "EMBEDDING",
  "GUARDRAIL",
]);

export type Level = "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";

/** One normalized span, the unit BeeTrace stores, prices and aggregates. */
export interface Observation {
  projectId: string;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  type: ObservationType;
  /** Epoch milliseconds (fractional). */
  startTime: number;
  endTime: number | null;
  completionStartTime: number | null;
  environment: string;
  release: string | null;
  version: string | null;
  traceName: string | null;
  userId: string | null;
  sessionId: string | null;
  tags: string[];
  level: Level;
  statusMessage: string | null;
  model: string | null;
  modelParameters: Record<string, unknown> | null;
  /** Token counts by usage type, as provided (e.g. input, output, cache_read_input_tokens). */
  usage: Record<string, number>;
  /** USD cost by usage type, including "total" when known. */
  cost: Record<string, number>;
  costSource: "provided" | "calculated" | null;
  pricingTier: string | null;
  totalTokens: number;
  totalCost: number;
  /** Serialized input / output (JSON text or plain text). */
  input: string | null;
  output: string | null;
  /** Trace-level input/output set explicitly via langfuse.trace.input/output. */
  traceInput: string | null;
  traceOutput: string | null;
  metadata: Record<string, unknown>;
  serviceName: string | null;
  scopeName: string | null;
  sdkName: string | null;
  /** True when this span is the root of its trace (no parent, or explicitly marked). */
  isRoot: boolean;
  /** R2 key of the raw OTLP payload this span came from. */
  rawKey: string;
  ingestedAt: number;
}

/** Canonical token buckets used for rollups and dashboards. */
export interface TokenBuckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  other: number;
  total: number;
}

/** Work on data that is already stored, sent through the ingest queue so it is retried and alerted on. */
export type MaintenanceMessage =
  /** Prices calls that were stored with no price (see ProjectStore.reprice). */
  | { kind: "reprice"; projectId: string; models: string[] }
  /** Re-queues uploads received in [from, to) that left no spans in the project store. */
  | { kind: "reconcile"; projectId: string; from: number; to: number; dryRun?: boolean }
  /** Adds history from another system (src/ingest/history.ts). One gzip member of `key` in TRACES. */
  | { kind: "import"; projectId: string; key: string; offset: number; length: number; result: string }
  /** Writes what the project store counts and holds to `prefix` in TRACES, to check it from outside. */
  | { kind: "export"; projectId: string; prefix: string; tables: ("rollups" | "traces" | "spans")[] };

export type QueueMessage = IngestMessage | MaintenanceMessage;

export interface IngestMessage {
  /** Payload format; absent means OTLP (messages queued before batch ingestion existed). */
  kind?: "otlp" | "langfuse-batch";
  projectId: string;
  key: string;
  contentType: string;
  contentEncoding: string | null;
  receivedAt: number;
  /** Queued again on purpose: the outcome is reported, and a dead letter for it is closed. */
  replay?: boolean;
}
