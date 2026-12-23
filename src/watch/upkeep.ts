/**
 * Hourly upkeep (cron): keeps every project's alarm alive, warns before a project store fills up,
 * and starts one-time maintenance jobs.
 */
import { alert, errorText } from "../alert";
import type { Env } from "../env";
import type { QueueMessage } from "../types";

/** A Durable Object stops accepting writes at 10 GB. */
export const STORE_LIMIT_BYTES = 10e9;
const WARN_BYTES = 7.5e9;

export async function hourlyUpkeep(env: Env): Promise<void> {
  const { results: projects } = await env.DB.prepare(`SELECT id FROM projects`).all<{ id: string }>();
  for (const { id } of projects) {
    try {
      const store = env.PROJECT.get(env.PROJECT.idFromName(id));
      await store.keepAlarm();
      const stats = (await store.stats()) as Record<string, number | null>;
      const bytes = Number(stats.databaseBytes ?? 0);
      const extra = { project: id, bytes, spans: stats.observations, oldestMs: stats.oldestObservationMs, ...(await store.archiveStatus()) };
      if (bytes >= WARN_BYTES) {
        await alert(env, { name: "store_nearly_full", message: `project store at ${(bytes / 1e9).toFixed(1)} of 10 GB; it stops accepting data when full`, extra });
      } else if (Number(stats.observations) > 0) {
        await alert(env, { name: "store_status", level: "info", message: `${(bytes / 1e9).toFixed(2)} GB`, extra });
      }
    } catch (err) {
      await alert(env, { name: "upkeep_failed", message: errorText(err), extra: { project: id } });
    }
  }
  await runOnce(env, "maintenance:2026-12-22", () => december22(env, projects.map((p) => p.id)));
}

/** Runs a job the first time only. Marked as done before it runs: every job here can be redone by hand. */
export async function runOnce(env: Env, key: string, job: () => Promise<void>): Promise<boolean> {
  const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO sync_state (key, value, updated_at) VALUES (?, 'started', ?)`).bind(key, Date.now()).run();
  if (claimed.meta.changes === 0) return false;
  await job();
  return true;
}

/**
 * Repairs for the December 2026 audit: price the calls stored at $0 before their models had a
 * price, and queue again the uploads that were lost since the oldest raw file (December 3).
 */
async function december22(env: Env, projectIds: string[]): Promise<void> {
  const send = (m: QueueMessage) => env.INGEST_QUEUE.send(m, { contentType: "json" });
  for (const projectId of projectIds) {
    await send({ kind: "reprice", projectId, models: ["claude-opus-5-6", "claude-sonnet-5-6"] });
    await send({ kind: "reconcile", projectId, from: Date.parse("2026-12-03T00:00:00Z"), to: Date.now() - 3_600_000 });
  }
  // The cleanup failed from December 17 without its error being recorded. It asked Vectorize to
  // delete up to 1000 vectors at once; ask for 1000 that don't exist to see what that answers.
  if (!env.VECTORS) return;
  try {
    await env.VECTORS.deleteByIds(Array.from({ length: 1000 }, (_, i) => `probe:${i}`));
    await alert(env, { name: "vector_probe", level: "info", message: "deleting 1000 ids at once is accepted" });
  } catch (err) {
    await alert(env, { name: "vector_probe", level: "info", message: `deleting 1000 ids at once fails: ${errorText(err)}` });
  }
}
