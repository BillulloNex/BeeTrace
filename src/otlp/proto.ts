/**
 * Minimal, dependency-free protobuf decoder for OTLP trace export requests
 * (opentelemetry/proto/collector/trace/v1/trace_service.proto).
 *
 * Only the fields BeeTrace uses are decoded; everything else is skipped by wire type,
 * so newer OTLP versions with extra fields still decode.
 */
import type { Attributes, OtlpEvent, OtlpResourceSpans, OtlpScope, OtlpScopeSpans, OtlpSpan } from "./types";

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LEN = 2;
const WIRE_FIXED32 = 5;

/** 1M characters take at most 3M bytes; the margin allows for JSON whitespace and escapes. */
const MAX_STRING_BYTES = 6_000_000;

const utf8 = new TextDecoder("utf-8");

class Reader {
  pos: number;
  private readonly view: DataView;

  constructor(
    private readonly buf: Uint8Array,
    start = 0,
    readonly end = buf.length,
  ) {
    this.pos = start;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  /** Varint as bigint (safe for int64/uint64). */
  varintBig(): bigint {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (this.pos >= this.end) throw new Error("protobuf: truncated varint");
      const byte = this.buf[this.pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 70n) throw new Error("protobuf: varint too long");
    }
  }

  /** Varint as number; for tags, lengths and small enums. */
  varint(): number {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new Error("protobuf: truncated varint");
      const byte = this.buf[this.pos++]!;
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return result;
      multiplier *= 128;
    }
    throw new Error("protobuf: varint too long");
  }

  fixed64(): bigint {
    if (this.pos + 8 > this.end) throw new Error("protobuf: truncated fixed64");
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  double(): number {
    if (this.pos + 8 > this.end) throw new Error("protobuf: truncated double");
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  /** Returns [start, end) of a length-delimited field and advances past it. */
  lenRange(): [number, number] {
    const len = this.varint();
    const start = this.pos;
    const end = start + len;
    if (end > this.end) throw new Error("protobuf: truncated length-delimited field");
    this.pos = end;
    return [start, end];
  }

  bytes(): Uint8Array {
    const [s, e] = this.lenRange();
    return this.buf.subarray(s, e);
  }

  string(): string {
    const bytes = this.bytes();
    // Every use of a text cuts it to 1M characters or less, so the rest of a huge one isn't decoded.
    return utf8.decode(bytes.length > MAX_STRING_BYTES ? bytes.subarray(0, MAX_STRING_BYTES) : bytes);
  }

  sub(): Reader {
    const [s, e] = this.lenRange();
    return new Reader(this.buf, s, e);
  }

  skip(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.varintBig();
        return;
      case WIRE_FIXED64:
        this.pos += 8;
        return;
      case WIRE_LEN:
        this.lenRange();
        return;
      case WIRE_FIXED32:
        this.pos += 4;
        return;
      default:
        throw new Error(`protobuf: unsupported wire type ${wireType}`);
    }
  }

  tag(): [field: number, wireType: number] {
    const t = this.varint();
    return [Math.floor(t / 8), t & 7];
  }
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]!];
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function int64ToJs(v: bigint): number | string {
  // AnyValue.int_value is int64: reinterpret the unsigned varint as signed.
  const signed = BigInt.asIntN(64, v);
  return signed >= BigInt(Number.MIN_SAFE_INTEGER) && signed <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(signed)
    : signed.toString();
}

function decodeAnyValue(r: Reader): unknown {
  let value: unknown = null;
  while (!r.done) {
    const [field, wt] = r.tag();
    switch (field) {
      case 1:
        value = r.string();
        break;
      case 2:
        value = r.varint() !== 0;
        break;
      case 3:
        value = int64ToJs(r.varintBig());
        break;
      case 4:
        value = r.double();
        break;
      case 5: {
        const arr: unknown[] = [];
        const ar = r.sub();
        while (!ar.done) {
          const [f, w] = ar.tag();
          if (f === 1) arr.push(decodeAnyValue(ar.sub()));
          else ar.skip(w);
        }
        value = arr;
        break;
      }
      case 6: {
        const obj: Record<string, unknown> = {};
        const kr = r.sub();
        while (!kr.done) {
          const [f, w] = kr.tag();
          if (f === 1) {
            const [k, v] = decodeKeyValue(kr.sub());
            obj[k] = v;
          } else kr.skip(w);
        }
        value = obj;
        break;
      }
      case 7:
        value = toBase64(r.bytes());
        break;
      default:
        r.skip(wt);
    }
  }
  return value;
}

function decodeKeyValue(r: Reader): [string, unknown] {
  let key = "";
  let value: unknown = null;
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 1) key = r.string();
    else if (field === 2) value = decodeAnyValue(r.sub());
    else r.skip(wt);
  }
  return [key, value];
}

function addAttribute(attrs: Attributes, r: Reader): void {
  const [k, v] = decodeKeyValue(r);
  if (k) attrs[k] = v;
}

function decodeEvent(r: Reader): OtlpEvent {
  const ev: OtlpEvent = { timeUnixNano: 0n, name: "", attributes: {} };
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 1 && wt === WIRE_FIXED64) ev.timeUnixNano = r.fixed64();
    else if (field === 2) ev.name = r.string();
    else if (field === 3) addAttribute(ev.attributes, r.sub());
    else r.skip(wt);
  }
  return ev;
}

function decodeStatus(r: Reader): { code: number; message: string } {
  const st = { code: 0, message: "" };
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 2) st.message = r.string();
    else if (field === 3) st.code = r.varint();
    else r.skip(wt);
  }
  return st;
}

function decodeSpan(r: Reader): OtlpSpan {
  const span: OtlpSpan = {
    traceId: "",
    spanId: "",
    parentSpanId: "",
    name: "",
    kind: 0,
    startTimeUnixNano: 0n,
    endTimeUnixNano: 0n,
    attributes: {},
    events: [],
    status: { code: 0, message: "" },
  };
  while (!r.done) {
    const [field, wt] = r.tag();
    switch (field) {
      case 1:
        span.traceId = toHex(r.bytes());
        break;
      case 2:
        span.spanId = toHex(r.bytes());
        break;
      case 4:
        span.parentSpanId = toHex(r.bytes());
        break;
      case 5:
        span.name = r.string();
        break;
      case 6:
        span.kind = r.varint();
        break;
      case 7:
        if (wt === WIRE_FIXED64) span.startTimeUnixNano = r.fixed64();
        else r.skip(wt);
        break;
      case 8:
        if (wt === WIRE_FIXED64) span.endTimeUnixNano = r.fixed64();
        else r.skip(wt);
        break;
      case 9:
        addAttribute(span.attributes, r.sub());
        break;
      case 11:
        span.events.push(decodeEvent(r.sub()));
        break;
      case 15:
        span.status = decodeStatus(r.sub());
        break;
      default:
        r.skip(wt);
    }
  }
  return span;
}

function decodeScope(r: Reader): OtlpScope {
  const scope: OtlpScope = { name: "", version: "", attributes: {} };
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 1) scope.name = r.string();
    else if (field === 2) scope.version = r.string();
    else if (field === 3) addAttribute(scope.attributes, r.sub());
    else r.skip(wt);
  }
  return scope;
}

function decodeScopeSpans(r: Reader): OtlpScopeSpans {
  const ss: OtlpScopeSpans = { scope: { name: "", version: "", attributes: {} }, spans: [] };
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 1) ss.scope = decodeScope(r.sub());
    else if (field === 2) ss.spans.push(decodeSpan(r.sub()));
    else r.skip(wt);
  }
  return ss;
}

function decodeResourceSpans(r: Reader): OtlpResourceSpans {
  const rs: OtlpResourceSpans = { resource: { attributes: {} }, scopeSpans: [] };
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 1) {
      const rr = r.sub();
      while (!rr.done) {
        const [f, w] = rr.tag();
        if (f === 1) addAttribute(rs.resource.attributes, rr.sub());
        else rr.skip(w);
      }
    } else if (field === 2) rs.scopeSpans.push(decodeScopeSpans(r.sub()));
    else r.skip(wt);
  }
  return rs;
}

/** Decodes one Resource message. */
export function decodeResourceBytes(buf: Uint8Array): Attributes {
  const r = new Reader(buf);
  const attributes: Attributes = {};
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 1) addAttribute(attributes, r.sub());
    else r.skip(wt);
  }
  return attributes;
}

/** Decodes one InstrumentationScope message. */
export const decodeScopeBytes = (buf: Uint8Array): OtlpScope => decodeScope(new Reader(buf));

/** Decodes one Span message. */
export const decodeSpanBytes = (buf: Uint8Array): OtlpSpan => decodeSpan(new Reader(buf));

/** Decodes a binary ExportTraceServiceRequest. */
export function decodeTraceRequest(buf: Uint8Array): OtlpResourceSpans[] {
  const r = new Reader(buf);
  const out: OtlpResourceSpans[] = [];
  while (!r.done) {
    const [field, wt] = r.tag();
    if (field === 1) out.push(decodeResourceSpans(r.sub()));
    else r.skip(wt);
  }
  return out;
}
