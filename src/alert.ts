/**
 * Operational alerts. Errors and warnings become issues, "info" becomes a log line. Sent to BeeLogs (Thomas's error tracker, Sentry ingest protocol) when
 * ALERT_DSN is set, and always written to the Worker's log. Used where a failure would otherwise
 * pass unnoticed: lost uploads, a failing cleanup or archive, storage close to its limit.
 *
 * Messages must not contain trace content: ids, counts and error texts only.
 */
import type { Env } from "./env";

export type AlertLevel = "error" | "warning" | "info";

export interface Alert {
  /** Stable name; alerts with the same name are grouped into one issue. */
  name: string;
  message: string;
  level?: AlertLevel;
  extra?: Record<string, unknown>;
}

export function errorText(err: unknown): string {
  return (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 1000);
}

export function parseDsn(dsn: string | undefined): { url: string; key: string } | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn);
    const project = u.pathname.replace(/^\/+/, "");
    if (!u.username || !project) return null;
    return { url: `${u.protocol}//${u.host}/api/${project}/envelope/`, key: u.username };
  } catch {
    return null;
  }
}

const lines = (...items: unknown[]) => items.map((x) => JSON.stringify(x)).join("\n");

function eventEnvelope(a: Alert, level: AlertLevel): string {
  const eventId = crypto.randomUUID().replace(/-/g, "");
  const project = a.extra?.project;
  return lines(
    { event_id: eventId, sent_at: new Date().toISOString() },
    { type: "event" },
    {
      event_id: eventId,
      timestamp: Date.now() / 1000,
      platform: "javascript",
      environment: "production",
      level,
      logger: a.name,
      message: `${a.name}: ${a.message}`,
      fingerprint: [a.name, String(project ?? "")],
      tags: { alert: a.name, ...(project ? { project: String(project) } : {}) },
      extra: a.extra ?? {},
    },
  );
}

function logEnvelope(a: Alert): string {
  const attributes: Record<string, { value: unknown; type: string }> = { "sentry.environment": { value: "production", type: "string" } };
  for (const [k, v] of Object.entries(a.extra ?? {})) {
    if (typeof v === "number") attributes[k] = { value: v, type: Number.isInteger(v) ? "integer" : "double" };
    else if (typeof v === "boolean") attributes[k] = { value: v, type: "boolean" };
    else attributes[k] = { value: typeof v === "string" ? v : JSON.stringify(v), type: "string" };
  }
  return lines(
    { sent_at: new Date().toISOString() },
    { type: "log", item_count: 1, content_type: "application/vnd.sentry.items.log+json" },
    {
      items: [
        {
          timestamp: Date.now() / 1000,
          trace_id: crypto.randomUUID().replace(/-/g, ""),
          level: "info",
          body: `${a.name}: ${a.message} ${JSON.stringify(a.extra ?? {})}`.slice(0, 7_500),
          attributes,
        },
      ],
    },
  );
}

/** Never throws: an alert that can't be delivered must not break what it reports on. */
export async function alert(env: Pick<Env, "ALERT_DSN">, a: Alert): Promise<void> {
  const level = a.level ?? "error";
  console[level === "error" ? "error" : level === "warning" ? "warn" : "log"](
    JSON.stringify({ event: "alert", name: a.name, message: a.message, ...a.extra }),
  );
  const target = parseDsn(env.ALERT_DSN);
  if (!target) return;
  const body = level === "info" ? logEnvelope(a) : eventEnvelope(a, level);
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: {
        "content-type": "application/x-sentry-envelope",
        "x-sentry-auth": `Sentry sentry_version=7, sentry_client=beetrace/1, sentry_key=${target.key}`,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error(`alert not delivered: HTTP ${res.status}`);
    await res.body?.cancel();
  } catch (err) {
    console.error(`alert not delivered: ${err}`);
  }
}
