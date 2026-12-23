/**
 * Hourly upkeep (cron): keeps every project's alarm alive, logs every store's size and
 * warns before one fills up.
 */
import { alert, errorText } from "../alert";
import type { Env } from "../env";

/** A Durable Object stops accepting writes at 10 GB. */
export const STORE_LIMIT_BYTES = 10e9;
/** Stores start making room at 7 GB (src/store/project.ts), so reaching this means that is not keeping up. */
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
      const extra = { project: id, bytes, spans: stats.observations, oldestMs: stats.oldestObservationMs, traces: stats.traces, completeFrom: await store.completeFrom() };
      if (bytes >= WARN_BYTES) {
        await alert(env, { name: "store_nearly_full", message: `project store at ${(bytes / 1e9).toFixed(1)} of 10 GB; it stops accepting data when full`, extra });
      } else if (Number(stats.observations) > 0) {
        await alert(env, { name: "store_status", level: "info", message: `${(bytes / 1e9).toFixed(2)} GB`, extra });
      }
    } catch (err) {
      await alert(env, { name: "upkeep_failed", message: errorText(err), extra: { project: id } });
    }
  }
}
