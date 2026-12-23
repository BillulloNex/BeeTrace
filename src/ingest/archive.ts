/**
 * Flat record written to the long-term archive (Pipelines stream -> Iceberg table in R2). A span
 * that changes is archived again; readers keep the row with the latest archived_at per span_id.
 * Keep field names in sync with schema/archive-stream.json.
 */
import { tokenBuckets } from "../pricing/prices";
import type { Observation } from "../types";

/** Pipelines refuses a request over 5 MB; one record has to stay well below that. */
export const MAX_RECORD_BYTES = 4_000_000;

const encoder = new TextEncoder();

export interface EncodedRecord {
  record: Record<string, unknown>;
  bytes: number;
}

/** The archive record and its size. Input and output are cut only when the record would not fit. */
export function encodeArchiveRecord(o: Observation, archivedAt: number): EncodedRecord {
  const record = { ...toArchiveRecord(o), io_truncated: false, archived_at: new Date(archivedAt).toISOString() };
  let bytes = encoder.encode(JSON.stringify(record)).length;
  for (let keep = 500_000; bytes > MAX_RECORD_BYTES && keep >= 1; keep = Math.floor(keep / 2)) {
    record.input = (o.input ?? "").slice(0, keep);
    record.output = (o.output ?? "").slice(0, keep);
    record.io_truncated = true;
    bytes = encoder.encode(JSON.stringify(record)).length;
  }
  return { record, bytes };
}

export function toArchiveRecord(o: Observation) {
  const b = tokenBuckets(o.usage);
  return {
    project_id: o.projectId,
    trace_id: o.traceId,
    span_id: o.spanId,
    parent_span_id: o.parentSpanId ?? "",
    name: o.name,
    type: o.type,
    start_time: new Date(o.startTime).toISOString(),
    end_time: o.endTime === null ? null : new Date(o.endTime).toISOString(),
    environment: o.environment,
    release: o.release ?? "",
    trace_name: o.traceName ?? "",
    user_id: o.userId ?? "",
    session_id: o.sessionId ?? "",
    tags: JSON.stringify(o.tags),
    level: o.level,
    status_message: o.statusMessage ?? "",
    model: o.model ?? "",
    model_parameters: o.modelParameters ? JSON.stringify(o.modelParameters) : "",
    usage: JSON.stringify(o.usage),
    cost: JSON.stringify(o.cost),
    cost_source: o.costSource ?? "",
    input_tokens: Math.round(b.input),
    output_tokens: Math.round(b.output),
    cache_read_tokens: Math.round(b.cacheRead),
    cache_write_tokens: Math.round(b.cacheWrite),
    reasoning_tokens: Math.round(b.reasoning),
    total_tokens: Math.round(b.total),
    total_cost: o.totalCost,
    input: o.input ?? "",
    output: o.output ?? "",
    metadata: JSON.stringify(o.metadata),
    service_name: o.serviceName ?? "",
    scope_name: o.scopeName ?? "",
    ingested_at: new Date(o.ingestedAt).toISOString(),
  };
}
