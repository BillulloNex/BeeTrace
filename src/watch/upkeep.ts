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
  // Retired projects too: they are only hidden, and still hold and receive data.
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
  await runOnce(env, "recount:2026-12-23", () => recountReplayed(env));
}

/** Runs a job the first time only. Marked as done before it runs: every job here can be redone by hand. */
export async function runOnce(env: Env, key: string, job: () => Promise<void>): Promise<boolean> {
  const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO sync_state (key, value, updated_at) VALUES (?, 'started', ?)`).bind(key, Date.now()).run();
  if (claimed.meta.changes === 0) return false;
  await job();
  return true;
}

/**
 * The lost-upload search of December 23 also brought back uploads whose spans cleanup had deleted,
 * counting their usage twice. Each project's oldest stored span, as logged just before that search.
 */
const OLDEST_BEFORE_REPLAY: Record<string, number> = {
  prj_ce1b2d4ce44a6d66: 1796298572186,
  prj_0ce544ad9d9b4adb: 1796312629280,
  prj_aa42f11cdf2ce4a5: 1796793630493,
  prj_3ccc694c696142a4: 1796778770251,
  prj_0980112950d2c99b: 1796431697382,
  prj_48dc3e211c2cca19: 1797469658607,
};

async function recountReplayed(env: Env): Promise<void> {
  for (const [projectId, before] of Object.entries(OLDEST_BEFORE_REPLAY)) {
    const message: QueueMessage = { kind: "recount", projectId, before };
    await env.INGEST_QUEUE.send(message, { contentType: "json" });
  }
}
