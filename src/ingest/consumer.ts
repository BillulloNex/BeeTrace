/**
 * Queue consumer: raw payload in R2 -> observations -> project store + search vectors.
 *
 * An upload can be 64 MB and a Worker has 128 MB, so OTLP bodies are decoded as a stream and
 * stored in small batches: memory use depends on the largest span, not on the upload.
 *
 * Delivery is at least once. The project store dedupes by span id + content hash and owns the
 * rollups, so processing an upload again (a retry, or a replay after a failure part-way) adds only
 * what is missing. The store also sends every new or changed span to the long-term archive.
 */
import { alert, errorText } from "../alert";
import type { Env } from "../env";
import { streamOtlpSpans, type OpenBody } from "../otlp/stream";
import type { IngestMessage, Observation, QueueMessage } from "../types";
import { loadCustomModels } from "../pricing/custom";
import { convertLangfuseBatch } from "./langfuse-batch";
import { mapSpan } from "./map";
import { reconcileUploads } from "./reconcile";
import { embedAndIndex } from "../search/vectors";
import type { EmbedCandidate, IngestResult } from "../store/project";

/** Observations are sent to the store in batches of about this many characters of content. */
const BATCH_CHARS = 2_000_000;
/** Stored bodies up to this size are read into memory once; larger ones are streamed from R2. */
const IN_MEMORY_BYTES = 4 * 1024 * 1024;

export interface IngestSummary {
  spans: number;
  inserted: number;
  updated: number;
  embedded: number;
  /** Spans too large to decode, left out. */
  oversize: number;
  /** First characters of the ids of traces that got new spans (a few, for the log). */
  traces: string[];
}

const obsSize = (o: Observation) =>
  (o.input?.length ?? 0) + (o.output?.length ?? 0) + (o.traceInput?.length ?? 0) + (o.traceOutput?.length ?? 0) + 4_000;

const projectStore = (env: Env, projectId: string) => env.PROJECT.get(env.PROJECT.idFromName(projectId));

async function embedCandidates(env: Env, projectId: string, toEmbed: EmbedCandidate[]): Promise<number> {
  if (toEmbed.length === 0 || !env.AI || !env.VECTORS) return 0;
  try {
    const done = await embedAndIndex(env, projectId, toEmbed);
    if (done.length > 0) await projectStore(env, projectId).markEmbedded(done);
    return done.length;
  } catch (err) {
    // Search is best effort; never fail ingestion because of it.
    console.error("embedding failed", err);
    return 0;
  }
}

function emptySummary(): IngestSummary {
  return { spans: 0, inserted: 0, updated: 0, embedded: 0, oversize: 0, traces: [] };
}

async function addResult(env: Env, projectId: string, s: IngestSummary, traceIds: Iterable<string>, r: IngestResult): Promise<void> {
  s.inserted += r.inserted;
  s.updated += r.updated;
  if (r.inserted > 0) {
    for (const id of traceIds) {
      const short = id.slice(0, 8);
      if (s.traces.length < 20 && !s.traces.includes(short)) s.traces.push(short);
    }
  }
  s.embedded += await embedCandidates(env, projectId, r.embed);
}

async function processLangfuseBatch(env: Env, msg: IngestMessage, text: string): Promise<IngestSummary> {
  const summary = emptySummary();
  const converted = convertLangfuseBatch(JSON.parse(text));
  if (converted.observations.length === 0 && converted.traces.length === 0) return summary;
  const custom = await loadCustomModels(env, msg.projectId);
  const result = await projectStore(env, msg.projectId).applyLangfuseBatch(msg.projectId, converted.observations, converted.traces, custom);
  summary.spans = converted.observations.length;
  await addResult(env, msg.projectId, summary, new Set(converted.observations.map((o) => o.traceId)), result);
  return summary;
}

export async function processIngestMessage(env: Env, msg: IngestMessage): Promise<IngestSummary> {
  const object = await env.RAW.get(msg.key);
  if (!object) {
    await alert(env, { name: "raw_upload_missing", message: "a queued upload is not in R2, nothing to ingest", extra: { key: msg.key, project: msg.projectId } });
    return emptySummary();
  }
  if (msg.kind === "langfuse-batch") return processLangfuseBatch(env, msg, await object.text());

  let open: OpenBody;
  if (object.size <= IN_MEMORY_BYTES) {
    const bytes = new Uint8Array(await object.arrayBuffer());
    open = async () => new Blob([bytes]).stream() as ReadableStream<Uint8Array>;
  } else {
    let first: R2ObjectBody | null = object;
    open = async () => {
      const o = first ?? (await env.RAW.get(msg.key));
      first = null;
      if (!o) throw new Error(`raw object disappeared: ${msg.key}`);
      return o.body as ReadableStream<Uint8Array>;
    };
  }

  const summary = emptySummary();
  const ctx = {
    customModels: await loadCustomModels(env, msg.projectId),
    projectId: msg.projectId,
    rawKey: msg.key,
    ingestedAt: msg.receivedAt,
  };
  const store = projectStore(env, msg.projectId);
  let batch: Observation[] = [];
  let batchSize = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const sending = batch;
    batch = [];
    batchSize = 0;
    const result = await store.ingest(msg.projectId, sending);
    summary.spans += sending.length;
    await addResult(env, msg.projectId, summary, new Set(sending.map((o) => o.traceId)), result);
  };

  let largestSkipped = 0;
  const spans = streamOtlpSpans(open, {
    contentType: msg.contentType,
    contentEncoding: msg.contentEncoding,
    onOversize: (bytes) => {
      summary.oversize++;
      largestSkipped = Math.max(largestSkipped, bytes);
    },
  });
  for await (const { span, resource, scope } of spans) {
    const o = mapSpan(span, resource, scope, ctx);
    if (!o) continue;
    const size = obsSize(o);
    if (batchSize + size > BATCH_CHARS) await flush();
    batch.push(o);
    batchSize += size;
  }
  await flush();
  if (summary.oversize > 0) {
    await alert(env, {
      name: "span_too_large",
      message: `${summary.oversize} span(s) too large to store were left out`,
      extra: { key: msg.key, project: msg.projectId, largestBytes: largestSkipped },
    });
  }
  return summary;
}

export async function processMessage(env: Env, msg: QueueMessage): Promise<Record<string, unknown>> {
  if (msg.kind === "reprice") {
    const r = await projectStore(env, msg.projectId).reprice(msg.models, await loadCustomModels(env, msg.projectId));
    await alert(env, { name: "reprice_done", level: "info", message: `priced ${r.repriced} calls`, extra: { project: msg.projectId, models: msg.models, ...r } });
    return { ...r };
  }
  if (msg.kind === "recount") {
    const r = await projectStore(env, msg.projectId).removeDoubleCounts(msg.before);
    await alert(env, { name: "recount_done", level: "info", message: `corrected ${r.corrected} of ${r.returned} spans`, extra: { project: msg.projectId, before: msg.before, ...r } });
    return { ...r };
  }
  if (msg.kind === "reconcile") {
    const r = await reconcileUploads(env, msg);
    await alert(env, {
      name: "reconcile_done",
      level: "info",
      message: `${r.missing} of ${r.uploads} uploads had left no spans; ${r.queued} queued again`,
      extra: { project: msg.projectId, from: msg.from, to: msg.to, ...r },
    });
    return { ...r };
  }
  const r = await processIngestMessage(env, msg);
  if (msg.replay) {
    await env.DB.prepare(`UPDATE dead_letters SET status = 'recovered', updated_at = ? WHERE key = ?`).bind(Date.now(), msg.key).run();
    await alert(env, { name: "upload_replayed", level: "info", message: `${r.inserted} new spans from ${r.spans}`, extra: { project: msg.projectId, key: msg.key, ...r } });
  }
  return { ...r };
}

/**
 * Messages that failed every retry. The failure is recorded before the last attempt, because that
 * attempt may be what kills the isolate; a second delivery means it did, so it isn't tried again.
 * The upload stays in R2 for 30 days and can be replayed (POST /api/dead-letters/replay).
 */
async function handleDeadLetter(env: Env, message: Message<QueueMessage>): Promise<void> {
  const msg = message.body;
  if (msg.kind === "reprice" || msg.kind === "reconcile" || msg.kind === "recount") {
    await alert(env, { name: "maintenance_failed", message: `${msg.kind} failed every retry`, extra: { project: msg.projectId } });
    return;
  }
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO dead_letters (key, project_id, message, status, first_seen, updated_at) VALUES (?, ?, ?, 'open', ?, ?)
     ON CONFLICT(key) DO UPDATE SET status = 'open', updated_at = excluded.updated_at`,
  )
    .bind(msg.key, msg.projectId, JSON.stringify(msg), now, now)
    .run();
  let error = "the last attempt was cut off (out of memory or time)";
  if (message.attempts <= 1) {
    try {
      const r = await processIngestMessage(env, msg);
      await env.DB.prepare(`UPDATE dead_letters SET status = 'recovered', updated_at = ? WHERE key = ?`).bind(Date.now(), msg.key).run();
      await alert(env, {
        name: "upload_recovered",
        level: "warning",
        message: "an upload failed every retry, then succeeded from the dead-letter queue",
        extra: { project: msg.projectId, key: msg.key, ...r },
      });
      return;
    } catch (err) {
      error = errorText(err);
    }
  }
  await env.DB.prepare(`UPDATE dead_letters SET error = ?, updated_at = ? WHERE key = ?`).bind(error, Date.now(), msg.key).run();
  await alert(env, {
    name: "upload_lost",
    message: `an upload could not be ingested: ${error}`,
    extra: { project: msg.projectId, key: msg.key, replay: "POST /api/dead-letters/replay, within 30 days of the upload" },
  });
}

export async function handleQueue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
  const dead = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    const id = "key" in message.body ? message.body.key : message.body.kind;
    try {
      if (dead) await handleDeadLetter(env, message);
      else {
        const r = await processMessage(env, message.body);
        console.log(JSON.stringify({ event: "ingested", project: message.body.projectId, ...r }));
      }
      message.ack();
    } catch (err) {
      console.error(`ingest failed for ${id} (attempt ${message.attempts})`, err);
      message.retry({ delaySeconds: Math.min(300, 10 * message.attempts) });
    }
  }
}
