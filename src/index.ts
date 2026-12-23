import { Hono } from "hono";
import { api } from "./api/routes";
import type { Env } from "./env";
import { handleQueue } from "./ingest/consumer";
import { handleLangfuseIngestion, handleOtlpTraces } from "./ingest/http";
import { handleMcp } from "./mcp/server";
import { alert, errorText } from "./alert";
import { hourlyUpkeep } from "./watch/upkeep";
import { syncAnthropicUsage } from "./sync/anthropic";
import type { QueueMessage } from "./types";

export { ProjectStore } from "./store/project";

const app = new Hono<{ Bindings: Env }>();

// OTLP/HTTP trace ingestion (Langfuse-compatible path and the plain OTLP path).
app.post("/api/public/otel/v1/traces", handleOtlpTraces);
app.post("/v1/traces", handleOtlpTraces);
// Langfuse batch ingestion API (older SDKs and custom integrations).
app.post("/api/public/ingestion", handleLangfuseIngestion);

// MCP server for AI agents: problems, traces, search, usage (read-only).
app.all("/mcp", handleMcp);

app.route("/", api);

// Everything else is the dashboard (static assets with SPA fallback).
app.all("*", async (c) => {
  if (c.req.path.startsWith("/api/")) return c.json({ error: "not found" }, 404);
  if (!c.env.ASSETS) return c.text("BeeTrace API", 200);
  return c.env.ASSETS.fetch(c.req.raw);
});

app.onError((err, c) => {
  console.error("unhandled error", err);
  return c.json({ error: "internal error" }, 500);
});

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<QueueMessage>, env: Env) {
    await handleQueue(batch, env);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(hourlyUpkeep(env).catch((err) => alert(env, { name: "upkeep_failed", message: errorText(err) })));
    if (!env.ANTHROPIC_ADMIN_KEY) return;
    ctx.waitUntil(
      syncAnthropicUsage(env).then(
        (r) => console.log(JSON.stringify({ event: "anthropic_sync", ...r })),
        (err) => console.error("anthropic sync failed", err),
      ),
    );
  },
} satisfies ExportedHandler<Env, QueueMessage>;
