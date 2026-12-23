/** Decoder for OTLP/JSON ExportTraceServiceRequest bodies. */
import { toHex } from "./proto";
import type { Attributes, OtlpEvent, OtlpResourceSpans, OtlpScope, OtlpScopeSpans, OtlpSpan } from "./types";

type Json = Record<string, any>;

const HEX_RE = /^[0-9a-f]*$/i;

/** OTLP/JSON ids are hex per spec, but some exporters send base64. Accept both. */
function normalizeId(id: unknown, hexLen: number): string {
  if (typeof id !== "string" || id === "") return "";
  if (id.length === hexLen && HEX_RE.test(id)) return id.toLowerCase();
  try {
    const bin = atob(id);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (bytes.length * 2 === hexLen) return toHex(bytes);
  } catch {
    // fall through
  }
  return id.toLowerCase();
}

function toBigInt(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  return 0n;
}

export function anyValueToJs(v: Json | null | undefined): unknown {
  if (!v || typeof v !== "object") return null;
  if ("stringValue" in v) return v.stringValue;
  if ("boolValue" in v) return Boolean(v.boolValue);
  if ("intValue" in v) {
    const n = Number(v.intValue);
    return Number.isSafeInteger(n) ? n : String(v.intValue);
  }
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("arrayValue" in v) return ((v.arrayValue?.values ?? []) as Json[]).map(anyValueToJs);
  if ("kvlistValue" in v) return attributesToObject(v.kvlistValue?.values);
  if ("bytesValue" in v) return v.bytesValue;
  return null;
}

function attributesToObject(list: unknown): Attributes {
  const out: Attributes = {};
  if (!Array.isArray(list)) return out;
  for (const kv of list as Json[]) {
    if (kv && typeof kv.key === "string") out[kv.key] = anyValueToJs(kv.value);
  }
  return out;
}

export function decodeSpanJson(value: unknown): OtlpSpan {
  const s = (value ?? {}) as Json;
  return {
    traceId: normalizeId(s.traceId, 32),
    spanId: normalizeId(s.spanId, 16),
    parentSpanId: normalizeId(s.parentSpanId, 16),
    name: typeof s.name === "string" ? s.name : "",
    kind: typeof s.kind === "number" ? s.kind : 0,
    startTimeUnixNano: toBigInt(s.startTimeUnixNano),
    endTimeUnixNano: toBigInt(s.endTimeUnixNano),
    attributes: attributesToObject(s.attributes),
    events: ((s.events ?? []) as Json[]).map(
      (e): OtlpEvent => ({
        timeUnixNano: toBigInt(e.timeUnixNano),
        name: typeof e.name === "string" ? e.name : "",
        attributes: attributesToObject(e.attributes),
      }),
    ),
    status: {
      code: typeof s.status?.code === "number" ? s.status.code : Number(s.status?.code ?? 0) || 0,
      message: typeof s.status?.message === "string" ? s.status.message : "",
    },
  };
}

export function decodeResourceJson(resource: unknown): Attributes {
  return attributesToObject((resource as Json | null)?.attributes);
}

export function decodeScopeJson(value: unknown): OtlpScope {
  const s = value as Json | null;
  return { name: s?.name ?? "", version: s?.version ?? "", attributes: attributesToObject(s?.attributes) };
}

export function decodeTraceRequestJson(body: unknown): OtlpResourceSpans[] {
  const root = (body ?? {}) as Json;
  const resourceSpans: Json[] = Array.isArray(root.resourceSpans) ? root.resourceSpans : [];
  return resourceSpans.map((rs) => {
    const scopes: Json[] = rs.scopeSpans ?? rs.instrumentationLibrarySpans ?? [];
    return {
      resource: { attributes: attributesToObject(rs.resource?.attributes) },
      scopeSpans: scopes.map(
        (ss): OtlpScopeSpans => ({
          scope: {
            name: ss.scope?.name ?? ss.instrumentationLibrary?.name ?? "",
            version: ss.scope?.version ?? ss.instrumentationLibrary?.version ?? "",
            attributes: attributesToObject(ss.scope?.attributes),
          },
          spans: ((ss.spans ?? []) as Json[]).map(decodeSpanJson),
        }),
      ),
    };
  });
}
