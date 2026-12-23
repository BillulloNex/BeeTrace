/**
 * Streaming OTLP decoder: yields one span at a time without ever holding the whole request, so a
 * 60 MB upload needs no more memory than its largest span. Handles protobuf and JSON bodies,
 * plain or gzip/deflate compressed (a small compressed body can be huge once unpacked).
 *
 * The body is read twice. A span needs its resource and scope, and neither format guarantees that
 * those come before the spans, so the first pass collects them and the second yields the spans.
 */
import { isJsonContentType } from "./decode";
import { decodeResourceJson, decodeScopeJson, decodeSpanJson } from "./json";
import { decodeResourceBytes, decodeScopeBytes, decodeSpanBytes } from "./proto";
import type { Attributes, OtlpScope, OtlpSpan } from "./types";

/** Largest encoded span that is decoded; a bigger one is skipped and counted, not fatal. */
export const MAX_SPAN_BYTES = { protobuf: 32 * 1024 * 1024, json: 16 * 1024 * 1024 };

export interface StreamedSpan {
  span: OtlpSpan;
  resource: Attributes;
  scope: OtlpScope;
}

export interface StreamOptions {
  contentType: string;
  contentEncoding: string | null;
  maxSpanBytes?: number;
  /** Called for each span too large to decode. */
  onOversize?: (bytes: number) => void;
}

export type OpenBody = () => Promise<ReadableStream<Uint8Array>>;

/** One located piece of the body. `rs` and `ss` say which resource and scope block it belongs to. */
type Piece =
  | { kind: "resource"; rs: number; bytes: Uint8Array }
  | { kind: "scope"; rs: number; ss: number; bytes: Uint8Array }
  | { kind: "span"; rs: number; ss: number; bytes: Uint8Array }
  | { kind: "oversize"; size: number };

type Pass = "headers" | "spans";

const NO_SCOPE: OtlpScope = { name: "", version: "", attributes: {} };

export async function* streamOtlpSpans(open: OpenBody, opts: StreamOptions): AsyncGenerator<StreamedSpan> {
  const json = isJsonContentType(opts.contentType);
  const max = opts.maxSpanBytes ?? (json ? MAX_SPAN_BYTES.json : MAX_SPAN_BYTES.protobuf);
  const pieces = async (pass: Pass) => {
    const body = decompressed(await open(), opts.contentEncoding);
    return json ? jsonPieces(body, pass, max) : protoPieces(body, pass, max);
  };
  const parse = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as unknown;

  const resources = new Map<number, Attributes>();
  const scopes = new Map<string, OtlpScope>();
  for await (const p of await pieces("headers")) {
    if (p.kind === "resource") resources.set(p.rs, json ? decodeResourceJson(parse(p.bytes)) : decodeResourceBytes(p.bytes));
    else if (p.kind === "scope") scopes.set(`${p.rs}/${p.ss}`, json ? decodeScopeJson(parse(p.bytes)) : decodeScopeBytes(p.bytes));
  }
  for await (const p of await pieces("spans")) {
    if (p.kind === "oversize") opts.onOversize?.(p.size);
    if (p.kind !== "span") continue;
    yield {
      span: json ? decodeSpanJson(parse(p.bytes)) : decodeSpanBytes(p.bytes),
      resource: resources.get(p.rs) ?? {},
      scope: scopes.get(`${p.rs}/${p.ss}`) ?? NO_SCOPE,
    };
  }
}

function decompressed(stream: ReadableStream<Uint8Array>, encoding: string | null): ReadableStream<Uint8Array> {
  const enc = (encoding ?? "").toLowerCase().trim();
  if (!enc || enc === "identity") return stream;
  if (enc !== "gzip" && enc !== "deflate") throw new Error(`unsupported content-encoding: ${enc}`);
  return stream.pipeThrough(new DecompressionStream(enc) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
}

// ------------------------------------------------------------------ protobuf

const LEN = 2;

/** Pull reader over a byte stream that keeps only the current chunk. */
class ByteReader {
  pos = 0;
  private chunk: Uint8Array = new Uint8Array(0);
  private at = 0;

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  /** Makes at least one byte available; false at the end of the stream. */
  private async fill(): Promise<boolean> {
    while (this.at >= this.chunk.length) {
      const { done, value } = await this.reader.read();
      if (done) return false;
      this.chunk = value;
      this.at = 0;
    }
    return true;
  }

  async atEnd(): Promise<boolean> {
    return !(await this.fill());
  }

  async varint(): Promise<number> {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 10; i++) {
      if (this.at >= this.chunk.length && !(await this.fill())) throw new Error("protobuf: truncated varint");
      const byte = this.chunk[this.at++]!;
      this.pos++;
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return result;
      multiplier *= 128;
    }
    throw new Error("protobuf: varint too long");
  }

  async bytes(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    await this.consume(n, (part, offset) => out.set(part, offset));
    return out;
  }

  async skip(n: number): Promise<void> {
    await this.consume(n, () => {});
  }

  private async consume(n: number, use: (part: Uint8Array, offset: number) => void): Promise<void> {
    let got = 0;
    while (got < n) {
      if (!(await this.fill())) throw new Error("protobuf: truncated length-delimited field");
      const take = Math.min(n - got, this.chunk.length - this.at);
      use(this.chunk.subarray(this.at, this.at + take), got);
      this.at += take;
      got += take;
    }
    this.pos += n;
  }

  async skipField(wireType: number): Promise<void> {
    if (wireType === 0) await this.varint();
    else if (wireType === 1) await this.skip(8);
    else if (wireType === LEN) await this.skip(await this.varint());
    else if (wireType === 5) await this.skip(4);
    else throw new Error(`protobuf: unsupported wire type ${wireType}`);
  }
}

async function* protoPieces(body: ReadableStream<Uint8Array>, pass: Pass, max: number): AsyncGenerator<Piece> {
  const reader = body.getReader();
  const r = new ByteReader(reader);
  const tag = async (): Promise<[number, number]> => {
    const t = await r.varint();
    return [Math.floor(t / 8), t & 7];
  };
  /** Reads a nested message's length and returns where it ends, checked against its parent. */
  const nested = async (parentEnd: number): Promise<number> => {
    const len = await r.varint();
    const end = r.pos + len;
    if (end > parentEnd) throw new Error("protobuf: truncated length-delimited field");
    return end;
  };
  let rs = -1;
  let ss = -1;
  try {
    while (!(await r.atEnd())) {
      const [field, wire] = await tag();
      if (field !== 1 || wire !== LEN) {
        await r.skipField(wire);
        continue;
      }
      rs++;
      const rsEnd = await nested(Infinity);
      while (r.pos < rsEnd) {
        const [f, w] = await tag();
        if (f === 1 && w === LEN && pass === "headers") {
          const end = await nested(rsEnd);
          yield { kind: "resource", rs, bytes: await r.bytes(end - r.pos) };
        } else if (f === 2 && w === LEN) {
          ss++;
          const ssEnd = await nested(rsEnd);
          while (r.pos < ssEnd) {
            const [f2, w2] = await tag();
            if (f2 === 1 && w2 === LEN && pass === "headers") {
              const end = await nested(ssEnd);
              yield { kind: "scope", rs, ss, bytes: await r.bytes(end - r.pos) };
            } else if (f2 === 2 && w2 === LEN && pass === "spans") {
              const size = (await nested(ssEnd)) - r.pos;
              if (size > max) {
                await r.skip(size);
                yield { kind: "oversize", size };
              } else yield { kind: "span", rs, ss, bytes: await r.bytes(size) };
            } else await r.skipField(w2);
          }
        } else await r.skipField(w);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// ------------------------------------------------------------------ JSON

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const SCOPE_LISTS = new Set(["scopeSpans", "instrumentationLibrarySpans"]);
const SCOPE_KEYS = new Set(["scope", "instrumentationLibrary"]);

interface Frame {
  array: boolean;
  /** Object: the key whose value is being read. */
  key: string;
}

/**
 * Finds the resource, scope and span objects of an OTLP/JSON body in a byte stream. It only tracks
 * strings, nesting and keys; the pieces it cuts out are checked by JSON.parse.
 */
async function* jsonPieces(body: ReadableStream<Uint8Array>, pass: Pass, max: number): AsyncGenerator<Piece> {
  const reader = body.getReader();
  const stack: Frame[] = [];
  const decoder = new TextDecoder();
  let rs = -1;
  let ss = -1;
  let started = false;
  let inString = false;
  let escaped = false;
  let expectKey = false;
  let keyBytes: number[] | null = null;

  let capture: { kind: "resource" | "scope" | "span"; parts: Uint8Array[]; size: number; depth: number } | null = null;

  const classify = (): "resource" | "scope" | "span" | null => {
    if (stack[0]?.key !== "resourceSpans") return null;
    if (stack.length === 3 && stack[2]!.key === "resource") return "resource";
    if (stack.length < 5 || !SCOPE_LISTS.has(stack[2]!.key)) return null;
    if (stack.length === 5 && SCOPE_KEYS.has(stack[4]!.key)) return "scope";
    if (stack.length === 6 && stack[4]!.key === "spans" && stack[5]!.array) return "span";
    return null;
  };

  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      let captureFrom = 0;
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i]!;
        if (inString) {
          if (escaped) escaped = false;
          else if (b === BACKSLASH) escaped = true;
          else if (b === QUOTE) {
            inString = false;
            if (keyBytes) {
              stack[stack.length - 1]!.key = decoder.decode(new Uint8Array(keyBytes));
              keyBytes = null;
              continue;
            }
          }
          keyBytes?.push(b);
          continue;
        }
        if (b === QUOTE) {
          inString = true;
          if (!capture && expectKey) {
            keyBytes = [];
            expectKey = false;
          }
          continue;
        }
        const opens = b === 0x7b || b === 0x5b;
        const closes = b === 0x7d || b === 0x5d;
        if (capture) {
          if (opens) capture.depth++;
          else if (closes && --capture.depth === 0) {
            const part = chunk.subarray(captureFrom, i + 1);
            const { kind, parts } = capture;
            const size = capture.size + part.length;
            capture = null;
            if (kind === "span" && pass === "spans") {
              if (size > max) yield { kind: "oversize", size };
              else yield { kind, rs, ss, bytes: concat([...parts, part], size) };
            } else if (kind !== "span" && pass === "headers") {
              const bytes = concat([...parts, part], size);
              yield kind === "resource" ? { kind, rs, bytes } : { kind, rs, ss, bytes };
            }
          }
          continue;
        }
        if (opens) {
          if (!started && b === 0x5b) throw new Error("OTLP JSON: body must be an object");
          started = true;
          const kind = b === 0x7b ? classify() : null;
          if (kind) {
            capture = { kind, parts: [], size: 0, depth: 1 };
            captureFrom = i;
            continue;
          }
          if (b === 0x7b && stack[0]?.key === "resourceSpans") {
            if (stack.length === 2) rs++;
            else if (stack.length === 4 && SCOPE_LISTS.has(stack[2]!.key)) ss++;
          }
          stack.push({ array: b === 0x5b, key: "" });
          expectKey = b === 0x7b;
        } else if (closes) {
          const top = stack.pop();
          if (!top || top.array !== (b === 0x5d)) throw new Error("OTLP JSON: unbalanced brackets");
          expectKey = false;
        } else if (b === 0x2c) {
          expectKey = stack.length > 0 && !stack[stack.length - 1]!.array;
        }
      }
      if (capture) {
        const part = chunk.subarray(captureFrom);
        capture.size += part.length;
        const wanted = capture.kind === "span" ? pass === "spans" && capture.size <= max : pass === "headers";
        // Copied: the stream may reuse the chunk's memory. An oversize or unwanted piece is only measured.
        if (wanted) capture.parts.push(part.slice());
        else capture.parts = [];
      }
    }
    if (!started || stack.length > 0 || capture || inString) throw new Error("OTLP JSON: truncated or empty body");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
