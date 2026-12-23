/**
 * Finds uploads that reached R2 but left nothing in the project store, and queues them again.
 *
 * Every stored span keeps the R2 key it came from, so an upload whose key no span carries was
 * either lost or held only spans that other uploads also delivered. Queueing the second kind again
 * changes nothing: the store skips identical spans and never replaces a span with an older copy.
 *
 * Uploads older than the hot window are left out: their spans have moved to R2, where the store's
 * keys don't show them. (Queueing them again would be harmless, but slow.)
 *
 * Covers OTLP uploads. Langfuse batch uploads are merged into spans without keeping their key.
 */
import { intVar, type Env } from "../env";
import type { IngestMessage, MaintenanceMessage } from "../types";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** More missing uploads than this means something else is wrong; report them, queue nothing. */
const MAX_REQUEUE = 1000;

export interface ReconcileResult {
  uploads: number;
  missing: number;
  queued: number;
  /** The first missing keys, with their size in bytes. */
  sample: string[];
}

/** raw/YYYY/MM/DD/HH/<project>/ for every hour touching [from, to). */
export function hourPrefixes(projectId: string, from: number, to: number): string[] {
  const out: string[] = [];
  for (let h = Math.floor(from / HOUR) * HOUR; h < to; h += HOUR) {
    const iso = new Date(h).toISOString();
    out.push(`raw/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(11, 13)}/${projectId}/`);
  }
  return out;
}

export function receivedAt(key: string): number {
  return Number(key.slice(key.lastIndexOf("/") + 1).split("-", 1)[0]);
}

export async function reconcileUploads(env: Env, msg: Extract<MaintenanceMessage, { kind: "reconcile" }>): Promise<ReconcileResult> {
  const store = env.PROJECT.get(env.PROJECT.idFromName(msg.projectId));
  const known = new Set<string>();
  for (let after: number | null = 0; after !== null; ) {
    const page: { keys: string[]; next: number | null } = await store.rawKeys(after, 2000);
    for (const k of page.keys) known.add(k);
    after = page.next;
  }

  // A day of margin: an upload holds spans that started before it was received.
  const from = Math.max(msg.from, Date.now() - (intVar(env.HOT_DAYS, 14) - 1) * DAY);
  let uploads = 0;
  const missing: { key: string; size: number }[] = [];
  for (const prefix of hourPrefixes(msg.projectId, from, msg.to)) {
    let cursor: string | undefined;
    do {
      const page: R2Objects = await env.RAW.list({ prefix, cursor, limit: 1000 });
      for (const o of page.objects) {
        const at = receivedAt(o.key);
        if (o.key.endsWith(".langfuse.json") || !(at >= from && at < msg.to)) continue;
        uploads++;
        if (!known.has(o.key)) missing.push({ key: o.key, size: o.size });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }

  let queued = 0;
  if (!msg.dryRun && missing.length <= MAX_REQUEUE) {
    for (const { key } of missing) {
      const head = await env.RAW.head(key);
      if (!head) continue;
      const message: IngestMessage = {
        kind: "otlp",
        projectId: msg.projectId,
        key,
        contentType: head.httpMetadata?.contentType ?? (key.endsWith(".json") ? "application/json" : "application/x-protobuf"),
        contentEncoding: head.httpMetadata?.contentEncoding ?? null,
        receivedAt: receivedAt(key),
        replay: true,
      };
      await env.INGEST_QUEUE.send(message, { contentType: "json" });
      queued++;
    }
  }
  return { uploads, missing: missing.length, queued, sample: missing.slice(0, 50).map((m) => `${m.key} (${m.size})`) };
}
