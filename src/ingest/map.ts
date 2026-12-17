/**
 * Maps decoded OTLP spans to BeeTrace observations.
 *
 * Attribute precedence follows Langfuse's OTel ingestion so existing instrumentation
 * (Langfuse SDKs, Claude Code tracing, OpenLLMetry, OpenInference, Vercel AI SDK,
 * GenAI semantic conventions) lands with the same model, usage, cost and I/O.
 */
import { calculateCost, type ModelPrice } from "../pricing/prices";
import type { Attributes, OtlpResourceSpans, OtlpSpan } from "../otlp/types";
import { STATUS_ERROR } from "../otlp/types";
import { OBSERVATION_TYPES, type Level, type Observation, type ObservationType } from "../types";

/** Max characters kept per input/output field. Full payloads stay in the raw R2 object. */
export const MAX_IO_CHARS = 1_000_000;
const MAX_METADATA_VALUE_CHARS = 4_000;

function nsToMs(ns: bigint): number {
  if (ns <= 0n) return 0;
  // Keep microsecond precision without overflowing Number.
  return Number(ns / 1000n) / 1000;
}

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v.length > 0 ? v : null;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

export function tryParseJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

function toRecord(v: unknown): Record<string, unknown> | null {
  const parsed = tryParseJson(v);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

function toNumberRecord(v: unknown): Record<string, number> | null {
  const rec = toRecord(v);
  if (!rec) return null;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(rec)) {
    const n = num(val);
    if (n !== null) out[k] = n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function serialize(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (!s) return null;
  return s.length > MAX_IO_CHARS ? s.slice(0, MAX_IO_CHARS) : s;
}

function first(attrs: Attributes, keys: string[]): unknown {
  for (const k of keys) {
    const v = attrs[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

/** Rebuilds `prefix.0.role`, `prefix.0.content`, ... flattened lists (OpenLLMetry / OpenInference). */
function collectIndexed(attrs: Attributes, prefix: string): unknown[] | null {
  const items = new Map<number, Record<string, unknown>>();
  const p = `${prefix}.`;
  for (const [k, v] of Object.entries(attrs)) {
    if (!k.startsWith(p)) continue;
    const rest = k.slice(p.length);
    const dot = rest.indexOf(".");
    const idxStr = dot === -1 ? rest : rest.slice(0, dot);
    if (!/^\d+$/.test(idxStr)) continue;
    const idx = Number(idxStr);
    const field = dot === -1 ? "value" : rest.slice(dot + 1);
    const item = items.get(idx) ?? {};
    item[field] = tryParseJson(v);
    items.set(idx, item);
  }
  if (items.size === 0) return null;
  return [...items.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

const INPUT_KEYS = [
  "langfuse.observation.input",
  "gen_ai.input.messages",
  "gen_ai.prompt",
  "input.value",
  "ai.prompt.messages",
  "ai.prompt",
  "ai.toolCall.args",
  "gen_ai.tool.call.arguments",
  "mlflow.spanInputs",
  "gen_ai.system_instructions",
];
const OUTPUT_KEYS = [
  "langfuse.observation.output",
  "gen_ai.output.messages",
  "gen_ai.completion",
  "output.value",
  "ai.response.text",
  "ai.response.object",
  "ai.result.text",
  "ai.result.object",
  "ai.response.toolCalls",
  "ai.toolCall.result",
  "gen_ai.tool.call.result",
  "mlflow.spanOutputs",
];

/** Attributes that are mapped to first-class fields and need not be repeated in metadata. */
const CONSUMED_PREFIXES = [
  "langfuse.observation.input",
  "langfuse.observation.output",
  "langfuse.trace.input",
  "langfuse.trace.output",
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.prompt",
  "gen_ai.completion",
  "input.value",
  "output.value",
  "llm.input_messages",
  "llm.output_messages",
  "ai.prompt",
  "ai.response.text",
  "ai.response.object",
  "ai.result.",
  "mlflow.spanInputs",
  "mlflow.spanOutputs",
  "langfuse.observation.usage_details",
  "langfuse.observation.cost_details",
  "langfuse.observation.model.parameters",
];

function isConsumed(key: string): boolean {
  return CONSUMED_PREFIXES.some((p) => key === p || key.startsWith(`${p}.`) || (p.endsWith(".") && key.startsWith(p)));
}

function extractIO(attrs: Attributes, keys: string[], indexedPrefixes: string[]): unknown {
  const direct = first(attrs, keys);
  if (direct !== undefined) return tryParseJson(direct);
  for (const prefix of indexedPrefixes) {
    const list = collectIndexed(attrs, prefix);
    if (list) return list;
  }
  return undefined;
}

/** Older GenAI semconv put messages on span events (gen_ai.user.message, gen_ai.choice, ...). */
function ioFromEvents(span: OtlpSpan): { input?: unknown; output?: unknown } {
  const input: unknown[] = [];
  const output: unknown[] = [];
  for (const ev of span.events) {
    if (!ev.name.startsWith("gen_ai.")) continue;
    const role = ev.name.replace(/^gen_ai\./, "").replace(/\.message$/, "");
    const body = tryParseJson(ev.attributes["gen_ai.event.content"] ?? ev.attributes.content ?? ev.attributes.message ?? ev.attributes);
    if (ev.name === "gen_ai.choice" || ev.name === "gen_ai.content.completion") output.push(body);
    else if (ev.name === "gen_ai.content.prompt") input.push(body);
    else if (/\.(user|system|assistant|tool)\.message$/.test(ev.name)) input.push({ role, content: body });
  }
  return { input: input.length ? input : undefined, output: output.length ? output : undefined };
}

const OP_TYPE: Record<string, ObservationType> = {
  chat: "GENERATION",
  text_completion: "GENERATION",
  completion: "GENERATION",
  generate_content: "GENERATION",
  embeddings: "EMBEDDING",
  execute_tool: "TOOL",
  invoke_agent: "AGENT",
  create_agent: "AGENT",
};

const OPENINFERENCE_TYPE: Record<string, ObservationType> = {
  LLM: "GENERATION",
  TOOL: "TOOL",
  AGENT: "AGENT",
  CHAIN: "CHAIN",
  RETRIEVER: "RETRIEVER",
  EMBEDDING: "EMBEDDING",
  GUARDRAIL: "GUARDRAIL",
  EVALUATOR: "EVALUATOR",
  RERANKER: "RETRIEVER",
};

const VERCEL_GENERATION_OPS = new Set([
  "ai.generateText.doGenerate",
  "ai.streamText.doStream",
  "ai.generateObject.doGenerate",
  "ai.streamObject.doStream",
]);

function resolveType(attrs: Attributes, hasModel: boolean, hasUsage: boolean): ObservationType {
  const explicit = str(attrs["langfuse.observation.type"])?.toUpperCase();
  if (explicit && OBSERVATION_TYPES.has(explicit)) return explicit as ObservationType;
  const op = str(attrs["gen_ai.operation.name"]);
  if (op && OP_TYPE[op]) return OP_TYPE[op]!;
  const oi = str(attrs["openinference.span.kind"])?.toUpperCase();
  if (oi && OPENINFERENCE_TYPE[oi]) return OPENINFERENCE_TYPE[oi]!;
  const vercel = str(attrs["ai.operationId"]);
  if (vercel) {
    if (VERCEL_GENERATION_OPS.has(vercel)) return "GENERATION";
    if (vercel === "ai.toolCall") return "TOOL";
    if (vercel.endsWith(".doEmbed")) return "EMBEDDING";
  }
  if (hasModel && hasUsage) return "GENERATION";
  return "SPAN";
}

const MODEL_KEYS = [
  "langfuse.observation.model.name",
  "gen_ai.response.model",
  "gen_ai.request.model",
  "llm.response.model",
  "llm.model_name",
  "ai.model.id",
];

function extractUsage(attrs: Attributes): Record<string, number> {
  const provided = toNumberRecord(attrs["langfuse.observation.usage_details"]);
  if (provided) return provided;

  const usage: Record<string, number> = {};
  const set = (key: string, keys: string[]) => {
    for (const k of keys) {
      const n = num(attrs[k]);
      if (n !== null) {
        usage[key] = n;
        return;
      }
    }
  };
  set("input", [
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.prompt_tokens",
    "llm.token_count.prompt",
    "ai.usage.promptTokens",
    "ai.usage.inputTokens",
    "input_tokens",
  ]);
  set("output", [
    "gen_ai.usage.output_tokens",
    "gen_ai.usage.completion_tokens",
    "llm.token_count.completion",
    "ai.usage.completionTokens",
    "ai.usage.outputTokens",
    "output_tokens",
  ]);
  set("cache_read_input_tokens", [
    "gen_ai.usage.cache_read_input_tokens",
    "gen_ai.usage.cache_read.input_tokens",
    "llm.token_count.prompt_details.cache_read",
    "ai.usage.cachedInputTokens",
    "cache_read_tokens",
    "cache_read_input_tokens",
  ]);
  set("cache_creation_input_tokens", [
    "gen_ai.usage.cache_creation_input_tokens",
    "gen_ai.usage.cache_creation.input_tokens",
    "gen_ai.usage.cache_write.input_tokens",
    "llm.token_count.prompt_details.cache_write",
    "cache_creation_tokens",
    "cache_creation_input_tokens",
  ]);
  set("output_reasoning_tokens", [
    "gen_ai.usage.reasoning.output_tokens",
    "gen_ai.usage.reasoning_tokens",
    "gen_ai.usage.output_tokens_details.reasoning_tokens",
    "llm.token_count.completion_details.reasoning",
    "ai.usage.reasoningTokens",
  ]);
  // These conventions count cache reads/writes inside input and reasoning inside output (OTel GenAI:
  // "input_tokens SHOULD include cached tokens"). Store the parts once each, like Langfuse does, so
  // totals don't count cached or reasoning tokens twice. Exception (also Langfuse's): the AI SDK with
  // Anthropic reports Anthropic's own input_tokens, which already leaves the cache out.
  if (usage.input !== undefined && !inputExcludesCache(attrs, usage.input)) {
    usage.input = Math.max(usage.input - (usage.cache_read_input_tokens ?? 0) - (usage.cache_creation_input_tokens ?? 0), 0);
  }
  if (usage.output !== undefined && usage.output_reasoning_tokens !== undefined) {
    usage.output = Math.max(usage.output - usage.output_reasoning_tokens, 0);
  }
  const total = num(first(attrs, ["gen_ai.usage.total_tokens", "llm.token_count.total", "ai.usage.tokens"]));
  if (total !== null && Object.keys(usage).length === 0) usage.total = total;
  return usage;
}

function inputExcludesCache(attrs: Attributes, input: number): boolean {
  const raw = attrs["ai.response.providerMetadata"];
  if (typeof raw !== "string") return false;
  try {
    const anthropic = (JSON.parse(raw) as { anthropic?: { usage?: { input_tokens?: unknown } } }).anthropic;
    return anthropic?.usage?.input_tokens === input;
  } catch {
    return false;
  }
}

function extractProvidedCost(attrs: Attributes): Record<string, number> | null {
  const details = toNumberRecord(attrs["langfuse.observation.cost_details"]);
  if (details) return details;
  const total = num(first(attrs, ["gen_ai.usage.cost", "llm.cost.total"]));
  return total !== null ? { total } : null;
}

function extractModelParameters(attrs: Attributes): Record<string, unknown> | null {
  const explicit = toRecord(attrs["langfuse.observation.model.parameters"]);
  const params: Record<string, unknown> = { ...(explicit ?? {}) };
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("gen_ai.request.") && k !== "gen_ai.request.model") {
      params[k.slice("gen_ai.request.".length)] = v;
    } else if (k.startsWith("llm.invocation_parameters.")) {
      params[k.slice("llm.invocation_parameters.".length)] = v;
    }
  }
  const invocation = toRecord(attrs["llm.invocation_parameters"]);
  if (invocation) Object.assign(params, invocation);
  // Claude Code / Anthropic pricing-tier inputs. Claude Code's native tracing sets them as plain
  // attributes; the Langfuse Claude Code hook puts them under observation metadata.
  for (const k of ["speed", "effort", "service_tier"]) {
    const v = attrs[k] ?? attrs[`langfuse.observation.metadata.${k}`] ?? toRecord(attrs["langfuse.observation.metadata"])?.[k];
    if (v !== undefined && v !== null && params[k] === undefined) params[k] = v;
  }
  return Object.keys(params).length > 0 ? params : null;
}

function extractTags(attrs: Attributes): string[] {
  const raw = first(attrs, ["langfuse.trace.tags", "ai.telemetry.metadata.tags"]);
  if (raw === undefined) return [];
  const parsed = tryParseJson(raw);
  if (Array.isArray(parsed)) return parsed.map((t) => String(t)).filter(Boolean);
  if (typeof parsed === "string") return parsed.split(",").map((t) => t.trim()).filter(Boolean);
  return [];
}

function parseTimestamp(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const parsed = tryParseJson(v);
  const s = typeof parsed === "string" ? parsed.replace(/^"|"$/g, "") : parsed;
  if (typeof s === "number") return s > 1e14 ? s / 1e6 : s > 1e11 ? s : s * 1000;
  if (typeof s === "string") {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function resolveLevel(attrs: Attributes, span: OtlpSpan): Level {
  const explicit = str(attrs["langfuse.observation.level"])?.toUpperCase();
  if (explicit === "DEBUG" || explicit === "DEFAULT" || explicit === "WARNING" || explicit === "ERROR") return explicit;
  return span.status.code === STATUS_ERROR ? "ERROR" : "DEFAULT";
}

function truncateValue(v: unknown): unknown {
  if (typeof v === "string" && v.length > MAX_METADATA_VALUE_CHARS) return `${v.slice(0, MAX_METADATA_VALUE_CHARS)}…`;
  if (v && typeof v === "object") {
    const s = JSON.stringify(v);
    if (s.length > MAX_METADATA_VALUE_CHARS) return `${s.slice(0, MAX_METADATA_VALUE_CHARS)}…`;
  }
  return v;
}

function buildMetadata(attrs: Attributes, resource: Attributes, scopeName: string, scopeVersion: string): Record<string, unknown> {
  const md: Record<string, unknown> = {};
  const obsMeta = toRecord(attrs["langfuse.observation.metadata"]);
  if (obsMeta) for (const [k, v] of Object.entries(obsMeta)) md[k] = truncateValue(v);
  const traceMeta = toRecord(attrs["langfuse.trace.metadata"]);
  if (traceMeta) for (const [k, v] of Object.entries(traceMeta)) md[`trace.${k}`] = truncateValue(v);
  for (const [k, v] of Object.entries(attrs)) {
    if (isConsumed(k) || k === "langfuse.observation.metadata" || k === "langfuse.trace.metadata") continue;
    if (k.startsWith("langfuse.observation.metadata.")) {
      md[k.slice("langfuse.observation.metadata.".length)] = truncateValue(v);
      continue;
    }
    if (k.startsWith("langfuse.trace.metadata.")) {
      md[`trace.${k.slice("langfuse.trace.metadata.".length)}`] = truncateValue(v);
      continue;
    }
    md[`attributes.${k}`] = truncateValue(v);
  }
  for (const [k, v] of Object.entries(resource)) md[`resource.${k}`] = truncateValue(v);
  if (scopeName) md["scope.name"] = scopeName;
  if (scopeVersion) md["scope.version"] = scopeVersion;
  return md;
}

export interface MapContext {
  /** Project-specific model prices, checked before the built-in list. */
  customModels?: ModelPrice[];
  projectId: string;
  rawKey: string;
  ingestedAt: number;
}

export function mapSpan(
  span: OtlpSpan,
  resource: Attributes,
  scope: { name: string; version: string; attributes: Attributes },
  ctx: MapContext,
): Observation | null {
  if (!span.traceId || !span.spanId) return null;
  // Langfuse SDKs put the project public key on the scope; span attributes win over resource attributes.
  const attrs: Attributes = span.attributes;
  const all: Attributes = { ...resource, ...attrs };

  const model = str(first(attrs, MODEL_KEYS)) ?? null;
  const usage = extractUsage(attrs);
  const hasUsage = Object.keys(usage).length > 0;
  const type = resolveType(attrs, model !== null, hasUsage);
  const modelForType = model ?? (type === "GENERATION" || type === "EMBEDDING" ? str(attrs.model) : null);

  const startTime = nsToMs(span.startTimeUnixNano) || ctx.ingestedAt;
  const endTime = span.endTimeUnixNano > 0n ? nsToMs(span.endTimeUnixNano) : null;

  let completionStartTime = parseTimestamp(attrs["langfuse.observation.completion_start_time"]);
  if (completionStartTime === null) {
    const ttftMs = num(first(attrs, ["ttft_ms", "first_content_ms", "ai.response.msToFirstChunk", "ai.stream.msToFirstChunk"]));
    const ttftS = num(attrs["gen_ai.client.operation.time_to_first_chunk"]);
    if (ttftMs !== null) completionStartTime = startTime + ttftMs;
    else if (ttftS !== null) completionStartTime = startTime + ttftS * 1000;
  }

  let input = extractIO(attrs, INPUT_KEYS, ["gen_ai.prompt", "llm.input_messages"]);
  let output = extractIO(attrs, OUTPUT_KEYS, ["gen_ai.completion", "llm.output_messages"]);
  if (input === undefined || output === undefined) {
    const ev = ioFromEvents(span);
    input ??= ev.input;
    output ??= ev.output;
  }
  // Claude Code puts the user's prompt on the interaction span when prompt logging is enabled.
  if (input === undefined && attrs.user_prompt !== undefined) input = attrs.user_prompt;

  const modelParameters = type === "GENERATION" || type === "EMBEDDING" ? extractModelParameters(attrs) : null;
  const metadata = buildMetadata(attrs, resource, scope.name, scope.version);
  const priced = calculateCost({
    model: modelForType,
    usage,
    providedCost: extractProvidedCost(attrs),
    modelParameters,
    metadata,
    custom: ctx.customModels,
  });

  const usageTotal = usage.total ?? Object.entries(usage).reduce((s, [k, v]) => (k === "total" ? s : s + v), 0);
  const parentSpanId = span.parentSpanId && !/^0+$/.test(span.parentSpanId) ? span.parentSpanId : null;
  const asRoot = attrs["langfuse.internal.as_root"] === true || attrs["langfuse.internal.as_root"] === "true";

  return {
    projectId: ctx.projectId,
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId,
    name: span.name || "unnamed",
    type,
    startTime,
    endTime,
    completionStartTime,
    environment: str(first(all, ["langfuse.environment", "deployment.environment.name", "deployment.environment"])) ?? "default",
    release: str(first(all, ["langfuse.release"])),
    version: str(first(attrs, ["langfuse.version"])),
    traceName: str(attrs["langfuse.trace.name"]),
    userId: str(first(attrs, ["langfuse.user.id", "user.id", "ai.telemetry.metadata.userId"])),
    sessionId: str(first(attrs, ["langfuse.session.id", "session.id", "gen_ai.conversation.id", "ai.telemetry.metadata.sessionId"])),
    tags: extractTags(attrs),
    level: resolveLevel(attrs, span),
    statusMessage: str(attrs["langfuse.observation.status_message"]) ?? (span.status.message || null),
    model: modelForType,
    modelParameters,
    usage,
    cost: priced.cost,
    costSource: priced.source,
    pricingTier: priced.tier,
    totalTokens: usageTotal,
    totalCost: priced.total,
    input: serialize(input),
    output: serialize(output),
    traceInput: serialize(tryParseJson(attrs["langfuse.trace.input"])),
    traceOutput: serialize(tryParseJson(attrs["langfuse.trace.output"])),
    metadata,
    serviceName: str(resource["service.name"]),
    scopeName: scope.name || null,
    sdkName: str(resource["telemetry.sdk.name"]),
    isRoot: parentSpanId === null || asRoot,
    rawKey: ctx.rawKey,
    ingestedAt: ctx.ingestedAt,
  };
}

export function mapResourceSpans(resourceSpans: OtlpResourceSpans[], ctx: MapContext): Observation[] {
  const out: Observation[] = [];
  for (const rs of resourceSpans) {
    for (const ss of rs.scopeSpans) {
      for (const span of ss.spans) {
        const obs = mapSpan(span, rs.resource.attributes, ss.scope, ctx);
        if (obs) out.push(obs);
      }
    }
  }
  return out;
}
