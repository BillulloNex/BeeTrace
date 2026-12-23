import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { handleQueue } from "../src/ingest/consumer";
import { PART_BYTES, storeBody } from "../src/ingest/raw-body";
import { decodeOtlpBody } from "../src/otlp/decode";
import { streamOtlpSpans } from "../src/otlp/stream";
import type { Observation, QueueMessage } from "../src/types";

// ---- a minimal protobuf writer, so field order and sizes are under the test's control
const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
const len = (field: number, body: Uint8Array | string) => {
  const b = typeof body === "string" ? Buffer.from(body) : body;
  return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(b.length)]), b]);
};
const attr = (key: string, value: string) => Buffer.concat([len(1, key), len(2, len(1, value))]);
const hex = (n: number, bytes: number) => Buffer.from(n.toString(16).padStart(bytes * 2, "0"), "hex");
const span = (id: number, input: string, traceId = 1) =>
  Buffer.concat([len(1, hex(traceId, 16)), len(2, hex(id, 8)), len(5, `span ${id}`), len(9, attr("langfuse.observation.input", input))]);
const resource = (name: string) => len(1, len(1, attr("service.name", name)));
const scope = (name: string) => len(1, len(1, name));

function streamOf(body: Uint8Array, chunk = 65_536): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= body.length) return c.close();
      c.enqueue(new Uint8Array(body.subarray(at, (at += chunk))));
    },
  });
}

async function streamed(body: Uint8Array, contentType: string, contentEncoding: string | null = null, chunk = 7) {
  const out = [];
  for await (const s of streamOtlpSpans(async () => streamOf(body, chunk), { contentType, contentEncoding })) out.push(s);
  return out;
}

async function whole(body: Uint8Array, contentType: string) {
  return (await decodeOtlpBody(body, contentType, null)).flatMap((r) =>
    r.scopeSpans.flatMap((s) => s.spans.map((sp) => ({ span: sp, resource: r.resource.attributes, scope: s.scope }))),
  );
}

describe("streaming OTLP decoder", () => {
  const PB = "application/x-protobuf";
  const body = Buffer.concat([
    len(1, Buffer.concat([resource("svc-a"), len(2, Buffer.concat([scope("s1"), len(2, span(1, "hi")), len(2, span(2, "héllo 漢"))]))])),
    // Resource and scope after the spans: legal protobuf.
    len(1, Buffer.concat([len(2, Buffer.concat([len(2, span(3, "{}")), scope("s2")])), len(9, "future field"), resource("svc-b")])),
  ]);

  it.each([1, 7, 65_536])("matches the whole-body protobuf decoder with %i-byte chunks", async (chunk) => {
    const got = await streamed(body, PB, null, chunk);
    expect(got).toEqual(await whole(body, PB));
    expect(got.map((g) => [g.span.name, g.resource["service.name"], g.scope.name])).toEqual([
      ["span 1", "svc-a", "s1"],
      ["span 2", "svc-a", "s1"],
      ["span 3", "svc-b", "s2"],
    ]);
  });

  const s = (id: string, text: string) => ({
    traceId: "0".repeat(31) + "1", spanId: id.padStart(16, "0"), name: text, startTimeUnixNano: "1", endTimeUnixNano: "2",
    attributes: [{ key: 'k"\\{[', value: { stringValue: text } }, { key: "resource", value: { kvlistValue: { values: [] } } }],
  });
  const json = Buffer.from(
    JSON.stringify(
      {
        note: { spans: [{ resource: {} }], resourceSpans: 1 },
        resourceSpans: [
          { resource: { attributes: [{ key: "service.name", value: { stringValue: "svc" } }] }, scopeSpans: [{ scope: { name: "a", version: "1" }, spans: [s("1", 'quote " brace } ] \\'), s("2", "漢字")] }] },
          { scopeSpans: [{ spans: [s("3", "late scope")], scope: { name: "b" } }, { spans: [] }], resource: null },
          { instrumentationLibrarySpans: [{ instrumentationLibrary: { name: "old" }, spans: [s("4", "x")] }] },
        ],
      },
      null,
      1,
    ),
  );

  it.each([1, 7, 65_536])("matches the whole-body JSON decoder with %i-byte chunks", async (chunk) => {
    const got = await streamed(json, "application/json", null, chunk);
    expect(got).toHaveLength(4);
    expect(got).toEqual(await whole(json, "application/json"));
  });

  it("decodes gzip, and refuses truncated bodies", async () => {
    expect(await streamed(gzipSync(json), "application/json", "gzip")).toHaveLength(4);
    expect(await streamed(gzipSync(body), PB, "gzip")).toHaveLength(3);
    await expect(streamed(json.subarray(0, json.length - 3), "application/json")).rejects.toThrow(/truncated/);
    await expect(streamed(body.subarray(0, body.length - 3), PB)).rejects.toThrow(/truncated/);
  });

  it.each([["protobuf", body, PB], ["JSON", json, "application/json"]] as const)("skips a %s span over the size limit and keeps the rest", async (_n, b, type) => {
    const run = async (maxSpanBytes: number) => {
      const skipped: number[] = [];
      const got = [];
      const opts = { contentType: type, contentEncoding: null, maxSpanBytes, onOversize: (n: number) => skipped.push(n) };
      for await (const x of streamOtlpSpans(async () => streamOf(b, 16), opts)) got.push(x);
      return { skipped, got };
    };
    const all = await whole(b, type);
    const sizes = (await run(0)).skipped;
    expect(sizes).toHaveLength(all.length);
    const limit = Math.max(...sizes) - 1;
    const { skipped, got } = await run(limit);
    expect(skipped).toEqual(sizes.filter((n) => n > limit));
    expect(got).toEqual(all.filter((_, i) => sizes[i]! <= limit));
  });
});

// ---- consumer

interface Dead { key: string; status: string; error: string | null }
function fakeEnv(objects: Record<string, Uint8Array>, ingest: (o: Observation[]) => void) {
  const dead = new Map<string, Dead>();
  const reads: string[] = [];
  const env = {
    RAW: {
      get: async (key: string) => {
        const b = objects[key];
        if (!b) return null;
        reads.push(key);
        return { size: b.length, body: streamOf(b), arrayBuffer: async () => new Uint8Array(b).buffer, text: async () => Buffer.from(b).toString() };
      },
    },
    DB: {
      prepare: (sql: string) => ({
        bind: (...a: unknown[]) => ({
          all: async () => ({ results: [] }),
          run: async () => {
            if (/^INSERT INTO dead_letters/.test(sql)) dead.set(String(a[0]), { key: String(a[0]), status: "open", error: null });
            else if (/status = 'recovered'/.test(sql)) dead.get(String(a[1])) && (dead.get(String(a[1]))!.status = "recovered");
            else if (/SET error/.test(sql)) dead.get(String(a[2]))!.error = String(a[0]);
          },
        }),
      }),
    },
    PROJECT: {
      idFromName: (x: string) => x,
      get: () => ({
        ingest: async (_p: string, o: Observation[]) => {
          ingest(o);
          return { inserted: o.length, updated: 0, unchanged: 0, embed: [] };
        },
      }),
    },
    ALERT_DSN: "https://pub@logs.example/7",
  };
  return { env: env as unknown as Env, dead, reads };
}

const otlp = (key: string): QueueMessage => ({ kind: "otlp", projectId: "prj", key, contentType: "application/x-protobuf", contentEncoding: null, receivedAt: 1 });
function batch(queue: string, bodies: QueueMessage[], attempts = 1) {
  const messages = bodies.map((body) => ({ body, attempts, ack: vi.fn(), retry: vi.fn() }));
  return { batch: { queue, messages } as never, messages };
}

describe("ingest consumer", () => {
  const alerts: string[] = [];
  beforeEach(() => {
    alerts.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => (alerts.push(String(init.body)), new Response("{}"))));
    for (const m of ["error", "warn", "log"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ingests a 61 MB protobuf upload completely, in small batches", async () => {
    const input = "a".repeat(300_000);
    const spans = Array.from({ length: 210 }, (_, i) => len(2, span(i + 1, input)));
    const body = len(1, Buffer.concat([resource("t3code"), len(2, Buffer.concat([scope("s"), ...spans]))]));
    expect(body.length).toBeGreaterThan(61e6);
    const ids = new Set<string>();
    let largest = 0;
    const { env, reads } = fakeEnv({ big: body }, (o) => {
      o.forEach((x) => ids.add(x.spanId));
      largest = Math.max(largest, o.reduce((s, x) => s + (x.input?.length ?? 0), 0));
    });
    const { batch: b, messages } = batch("langflare-ingest", [otlp("big")]);
    await handleQueue(b, env);
    expect(messages[0]!.ack).toHaveBeenCalled();
    expect(ids.size).toBe(210);
    expect(largest).toBeLessThanOrEqual(2_000_000);
    expect(reads.length).toBe(2); // streamed twice, never read into memory
  });

  it("one bad message doesn't take the others down", async () => {
    const good = len(1, Buffer.concat([resource("x"), len(2, len(2, span(1, "ok")))]));
    const seen: string[] = [];
    const { env } = fakeEnv({ bad: Buffer.from([10, 200, 1, 5]), good }, (o) => seen.push(...o.map((x) => x.spanId)));
    const { batch: b, messages } = batch("langflare-ingest", [otlp("bad"), otlp("good")]);
    await handleQueue(b, env);
    expect(messages[0]!.retry).toHaveBeenCalled();
    expect(messages[1]!.ack).toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it("records and reports an upload that failed every retry", async () => {
    const { env, dead } = fakeEnv({ bad: Buffer.from([10, 200, 1, 5]) }, () => {});
    const { batch: b, messages } = batch("langflare-ingest-dlq", [otlp("bad")]);
    await handleQueue(b, env);
    expect(messages[0]!.ack).toHaveBeenCalled();
    expect(dead.get("bad")).toMatchObject({ status: "open", error: expect.stringContaining("truncated") });
    expect(alerts.join()).toContain("upload_lost");
  });

  it("recovers a dead letter that now works, and doesn't retry one that killed the isolate", async () => {
    const good = len(1, Buffer.concat([resource("x"), len(2, len(2, span(1, "ok")))]));
    const seen: string[] = [];
    const { env, dead } = fakeEnv({ good }, (o) => seen.push(...o.map((x) => x.spanId)));
    await handleQueue(batch("langflare-ingest-dlq", [otlp("good")]).batch, env);
    expect(dead.get("good")!.status).toBe("recovered");
    expect(seen).toHaveLength(1);
    await handleQueue(batch("langflare-ingest-dlq", [otlp("good")], 2).batch, env);
    expect(seen).toHaveLength(1);
    expect(dead.get("good")!.status).toBe("open");
    expect(alerts.at(-1)).toContain("upload_lost");
  });
});

describe("storing an upload", () => {
  function bucket() {
    const parts: Uint8Array[] = [];
    const state = { put: null as Uint8Array | null, completed: false, aborted: false, parts };
    return {
      state,
      b: {
        put: async (_k: string, v: Uint8Array) => void (state.put = v),
        createMultipartUpload: async () => ({
          uploadPart: async (n: number, v: Uint8Array) => (parts.push(v), { partNumber: n, etag: "" }),
          complete: async () => void (state.completed = true),
          abort: async () => void (state.aborted = true),
        }),
      } as unknown as R2Bucket,
    };
  }
  const data = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

  it("keeps a small body in one object and hands it back", async () => {
    const { b, state } = bucket();
    const r = await storeBody(b, "k", streamOf(data(100_000)), {}, 1e9);
    expect(r).toMatchObject({ status: "stored", size: 100_000 });
    expect(Buffer.compare(state.put!, data(100_000))).toBe(0);
  });

  it("uploads a large body in equal parts, unchanged", async () => {
    const { b, state } = bucket();
    const size = 2 * PART_BYTES + 12_345;
    expect(await storeBody(b, "k", streamOf(data(size)), {}, 1e9)).toEqual({ status: "stored", size, bytes: null });
    expect(state.parts.map((p) => p.length)).toEqual([PART_BYTES, PART_BYTES, 12_345]);
    expect(Buffer.compare(Buffer.concat(state.parts), data(size))).toBe(0);
    expect(state.completed).toBe(true);
  });

  it("refuses an empty or oversized body and leaves nothing behind", async () => {
    const { b, state } = bucket();
    expect(await storeBody(b, "k", streamOf(new Uint8Array(0)), {}, 10)).toEqual({ status: "empty" });
    expect(await storeBody(b, "k", streamOf(data(2 * PART_BYTES)), {}, PART_BYTES + 1)).toEqual({ status: "too_large" });
    expect(state.completed).toBe(false);
  });
});
