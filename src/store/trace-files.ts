/**
 * Old traces as plain files in R2 (bucket TRACES, no expiry). The project store keeps each trace's
 * summary row and the usage totals; the spans live here.
 *
 *   traces/<project>/<trace>/<sha>.index.json.gz   summary, and every span without its content
 *   traces/<project>/<trace>/<sha>.part.jsonl.gz   content (input, output, metadata), a few MB each
 *
 *   traces/<project>/<trace>/<sha>.page.json.gz    spans of a very long trace that don't fit the index
 *
 * A small trace has its content inside the index, so it is one file. Names are the hash of what is
 * inside: writing the same thing twice gives the same file, and spans that arrive later add a part
 * and a new index without touching the parts already there. The summary row names the current index.
 *
 * Every file is read back and compared before the caller may delete anything (see putVerified).
 */
import { gunzipText, gzipText } from "./codec";

type Value = string | number | null;
export type SpanRow = Record<string, Value>;

/** Content up to this many characters stays inside the index. */
const INLINE_CHARS = 256_000;
/** A part is closed once it holds this much. One span can hold about 2M characters. */
const PART_CHARS = 2_000_000;
/** The index holds up to this many spans; beyond that they go to pages, read one at a time. */
const PAGE_SPANS = 5_000;

interface SpanContent {
  input: string | null;
  output: string | null;
  metadata: string | null;
}

export interface IndexSpan extends Record<string, unknown> {
  span_id: string;
  start_ms: number;
  /** Where the content is: here, or in this part. */
  content?: SpanContent;
  part?: string;
}

export interface TraceIndex {
  v: 1;
  project_id: string;
  trace_id: string;
  /** The summary row when the file was written, with its full previews. */
  trace: SpanRow;
  spans: IndexSpan[];
  /** Pages with more spans, oldest first. A span that is in several places counts as in the last. */
  pages?: string[];
}

export class TraceFileError extends Error {}

/** Shown to people as is, and recognised by the API after crossing the Durable Object boundary. */
export const UNREADABLE = "This trace's details are in long-term storage and could not be read";

const unreadable = (why: string) => new TraceFileError(`${UNREADABLE}: ${why}`);

/** Trace ids come from clients; anything unusual in one must not change the path. */
function folder(projectId: string, traceId: string): string {
  return `traces/${projectId}/${encodeURIComponent(traceId)}/`;
}
const indexKey = (projectId: string, traceId: string, file: string) => `${folder(projectId, traceId)}${file}.index.json.gz`;
const partKey = (projectId: string, traceId: string, part: string) => `${folder(projectId, traceId)}${part}.part.jsonl.gz`;
const pageKey = (projectId: string, traceId: string, page: string) => `${folder(projectId, traceId)}${page}.page.json.gz`;

async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads a file and checks it against the hash in its name. */
async function read(bucket: R2Bucket, key: string, hash: string): Promise<string> {
  const object = await bucket.get(key);
  if (!object) throw unreadable(`${key} is missing`);
  let text: string;
  try {
    text = await gunzipText(await object.arrayBuffer());
  } catch {
    throw unreadable(`${key} is damaged`);
  }
  if ((await sha(text)) !== hash) throw unreadable(`${key} does not match its checksum`);
  return text;
}

/** Writes a file, reads it back from R2 and compares. Returns its hash. */
async function putVerified(bucket: R2Bucket, key: (hash: string) => string, text: string): Promise<{ hash: string; bytes: number }> {
  const hash = await sha(text);
  const gz = await gzipText(text);
  try {
    await bucket.put(key(hash), gz);
    await read(bucket, key(hash), hash);
  } catch {
    // R2 fails now and then; writing the same file again is safe.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await bucket.put(key(hash), gz);
    await read(bucket, key(hash), hash);
  }
  return { hash, bytes: gz.byteLength };
}

export async function readIndex(bucket: R2Bucket, projectId: string, traceId: string, file: string): Promise<TraceIndex> {
  const index = JSON.parse(await read(bucket, indexKey(projectId, traceId, file), file)) as TraceIndex;
  if (index.trace_id !== traceId || index.project_id !== projectId) throw unreadable("the file belongs to another trace");
  return index;
}

/** All spans of a trace in groups, each span once. Only one group needs to be in memory. */
export async function* spanGroups(bucket: R2Bucket, index: TraceIndex): AsyncGenerator<IndexSpan[]> {
  if (!index.pages?.length) return void (yield index.spans);
  const seen = new Set<string>();
  const fresh = (spans: IndexSpan[]) => spans.filter((s) => !seen.has(s.span_id) && seen.add(s.span_id));
  yield fresh(index.spans);
  for (const page of [...index.pages].reverse()) {
    yield fresh(JSON.parse(await read(bucket, pageKey(index.project_id, index.trace_id, page), page)) as IndexSpan[]);
  }
}

/** One span in full, with the same columns as a row in the store. Null when the trace doesn't have it. */
export async function readSpan(bucket: R2Bucket, index: TraceIndex, spanId: string): Promise<SpanRow | null> {
  let entry: IndexSpan | undefined;
  for await (const group of spanGroups(bucket, index)) if ((entry = group.find((s) => s.span_id === spanId))) break;
  if (!entry) return null;
  const { content, part, ...light } = entry;
  if (content) return { ...(light as SpanRow), ...content };
  if (!part) throw unreadable(`span ${spanId} has no content`);
  const text = await read(bucket, partKey(index.project_id, index.trace_id, part), part);
  for (const line of text.split("\n")) {
    if (!line) continue;
    const c = JSON.parse(line) as SpanContent & { span_id: string };
    if (c.span_id === spanId) return { ...(light as SpanRow), input: c.input, output: c.output, metadata: c.metadata };
  }
  throw unreadable(`span ${spanId} is not in its part`);
}

/** The columns of a span that the index keeps, without where its content is. */
export function lightSpan(s: IndexSpan): SpanRow {
  const { content: _c, part: _p, ...light } = s;
  return light as SpanRow;
}

/**
 * Builds the files of one trace. Spans added replace those of the same id in `prior`, the trace's
 * current index; the rest of `prior` is kept as it is. Holds at most about one part and one page
 * in memory.
 */
export class TraceFileWriter {
  bytes = 0;
  /** Ids of the spans added. */
  readonly added = new Set<string>();
  private readonly spans = new Map<string, IndexSpan>();
  private pending: { entry: IndexSpan; content: SpanContent }[] = [];
  private pendingChars = 0;
  private parts = 0;
  private readonly pages: string[];

  constructor(
    private readonly bucket: R2Bucket,
    private readonly projectId: string,
    private readonly traceId: string,
    prior: TraceIndex | null,
  ) {
    this.pages = [...(prior?.pages ?? [])];
    for (const s of prior?.spans ?? []) this.spans.set(s.span_id, s);
  }

  async add(row: SpanRow): Promise<void> {
    const { input = null, output = null, metadata = null, ...light } = row;
    const entry = light as unknown as IndexSpan;
    const content = { input, output, metadata } as SpanContent;
    this.spans.set(entry.span_id, entry);
    this.added.add(entry.span_id);
    this.pending.push({ entry, content });
    this.pendingChars += (content.input?.length ?? 0) + (content.output?.length ?? 0) + (content.metadata?.length ?? 0);
    if (this.pendingChars >= PART_CHARS) await this.closePart();
    if (this.spans.size >= PAGE_SPANS) await this.closePage();
  }

  private async closePage(): Promise<void> {
    await this.closePart();
    const text = JSON.stringify(this.sorted());
    this.spans.clear();
    const { hash, bytes } = await putVerified(this.bucket, (h) => pageKey(this.projectId, this.traceId, h), text);
    this.pages.push(hash);
    this.bytes += bytes;
  }

  private sorted(): IndexSpan[] {
    return [...this.spans.values()].sort((a, b) => a.start_ms - b.start_ms || (a.span_id < b.span_id ? -1 : 1));
  }

  private async closePart(): Promise<void> {
    const closing = this.pending;
    this.pending = [];
    this.pendingChars = 0;
    if (closing.length === 0) return;
    const text = closing.map(({ entry, content }) => JSON.stringify({ span_id: entry.span_id, ...content })).join("\n");
    const { hash, bytes } = await putVerified(this.bucket, (h) => partKey(this.projectId, this.traceId, h), text);
    for (const { entry } of closing) entry.part = hash;
    this.bytes += bytes;
    this.parts++;
  }

  /** Writes what is left and the index. Everything is in R2 and compared once this returns. */
  async finish(trace: SpanRow): Promise<{ file: string; index: TraceIndex }> {
    if (this.parts === 0 && this.pendingChars <= INLINE_CHARS) {
      for (const { entry, content } of this.pending) entry.content = content;
      this.pending = [];
    } else await this.closePart();
    const index: TraceIndex = { v: 1, project_id: this.projectId, trace_id: this.traceId, trace, spans: this.sorted() };
    if (this.pages.length > 0) index.pages = this.pages;
    const { hash, bytes } = await putVerified(this.bucket, (h) => indexKey(this.projectId, this.traceId, h), JSON.stringify(index));
    this.bytes += bytes;
    return { file: hash, index };
  }
}
