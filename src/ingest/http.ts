/**
 * OTLP/HTTP trace receiver. Compatible with:
 *  - Langfuse SDKs and integrations:  <host>/api/public/otel/v1/traces  (Basic public:secret key)
 *  - plain OTLP exporters:            <host>/v1/traces                  (same Basic auth header)
 *
 * The raw body is written to R2 and a pointer is queued; parsing, pricing and storage
 * happen in the queue consumer so ingestion stays fast and payload size is not limited
 * by the queue message size.
 */
import type { Context } from "hono";
import { authenticateProject, randomToken } from "../auth";
import type { Env } from "../env";
import { isJsonContentType } from "../otlp/decode";
import type { IngestMessage } from "../types";
import { mirror } from "./mirror";
import { storeBody } from "./raw-body";

const MAX_BODY_BYTES = 64 * 1024 * 1024;
/**
 * The batch API answers per event, so its body has to be parsed in memory here and in the consumer.
 * Langfuse itself accepts 4.5 MB; more than this is refused instead of running out of memory.
 */
const MAX_BATCH_BYTES = 10 * 1024 * 1024;

export function rawKey(projectId: string, now: Date, json: boolean, suffix = ""): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const h = String(now.getUTCHours()).padStart(2, "0");
  return `raw/${y}/${m}/${d}/${h}/${projectId}/${now.getTime()}-${randomToken(6)}${suffix}.${json ? "json" : "pb"}`;
}

function otlpResponse(c: Context, json: boolean, status: 200 | 400 | 401 | 413 | 415 = 200, message?: string) {
  if (json || status !== 200) {
    return c.json(status === 200 ? {} : { code: status, message: message ?? "error" }, status);
  }
  // An empty protobuf message is a valid ExportTraceServiceResponse.
  return c.body(null, 200, { "content-type": "application/x-protobuf" });
}

export async function handleOtlpTraces(c: Context<{ Bindings: Env }>): Promise<Response> {
  const contentType = c.req.header("content-type") ?? "application/x-protobuf";
  const json = isJsonContentType(contentType);
  if (!json && !contentType.includes("protobuf") && !contentType.includes("octet-stream")) {
    return otlpResponse(c, json, 415, `unsupported content-type ${contentType}`);
  }

  const projectId = await authenticateProject(c.env, c.req.header("authorization"));
  if (!projectId) {
    return c.json({ message: "Invalid credentials. Use HTTP Basic auth with your public and secret key." }, 401);
  }

  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return otlpResponse(c, json, 413, "payload too large");
  const now = new Date();
  const key = rawKey(projectId, now, json);
  const contentEncoding = c.req.header("content-encoding") ?? null;
  const stored = await storeBody(
    c.env.RAW,
    key,
    c.req.raw.body,
    { httpMetadata: { contentType, contentEncoding: contentEncoding ?? undefined }, customMetadata: { projectId } },
    MAX_BODY_BYTES,
  );
  if (stored.status === "empty") return otlpResponse(c, json);
  if (stored.status === "too_large") return otlpResponse(c, json, 413, "payload too large");
  // A body too big to keep in memory is streamed to the mirror from R2 instead.
  mirror(
    c,
    "/api/public/otel/v1/traces",
    stored.bytes ?? (async () => (await c.env.RAW.get(key))?.body ?? null),
    contentType,
    contentEncoding,
  );
  const message: IngestMessage = { kind: "otlp", projectId, key, contentType, contentEncoding, receivedAt: now.getTime() };
  await c.env.INGEST_QUEUE.send(message, { contentType: "json" });
  return otlpResponse(c, json);
}

/**
 * Langfuse batch ingestion (POST /api/public/ingestion). Responds like Langfuse: 207 with a
 * success entry per event id; the batch itself is processed asynchronously from the queue.
 */
export async function handleLangfuseIngestion(c: Context<{ Bindings: Env }>): Promise<Response> {
  const projectId = await authenticateProject(c.env, c.req.header("authorization"));
  if (!projectId) {
    return c.json({ message: "Invalid credentials. Use HTTP Basic auth with your public and secret key." }, 401);
  }
  if (Number(c.req.header("content-length") ?? "0") > MAX_BATCH_BYTES) return c.json({ message: "payload too large" }, 413);
  const text = await c.req.text();
  if (text.length > MAX_BATCH_BYTES) return c.json({ message: "payload too large" }, 413);
  let ids: string[];
  try {
    const parsed = JSON.parse(text) as { batch?: { id?: unknown }[] };
    if (!Array.isArray(parsed.batch)) return c.json({ message: "body must be { batch: [...] }" }, 400);
    ids = parsed.batch.map((e) => (typeof e?.id === "string" ? e.id : ""));
  } catch {
    return c.json({ message: "invalid JSON" }, 400);
  }
  if (ids.length > 0) {
    mirror(c, "/api/public/ingestion", text, "application/json", null);
    const now = new Date();
    const key = rawKey(projectId, now, true, ".langfuse");
    await c.env.RAW.put(key, text, { httpMetadata: { contentType: "application/json" }, customMetadata: { projectId } });
    const message: IngestMessage = {
      kind: "langfuse-batch",
      projectId,
      key,
      contentType: "application/json",
      contentEncoding: null,
      receivedAt: now.getTime(),
    };
    await c.env.INGEST_QUEUE.send(message, { contentType: "json" });
  }
  return c.json({ successes: ids.map((id) => ({ id, status: 201 })), errors: [] }, 207);
}
