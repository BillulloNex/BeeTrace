/**
 * Adds history from another system (Langfuse) to a project, straight into trace files: the project
 * store only gets the summary rows and the totals, so old data doesn't fill it. Nothing goes through
 * the ingest path, so nothing is mirrored back, priced again or embedded.
 *
 * scripts/import-langfuse.py prepares the files. Each queue message covers one gzip member with some
 * hundred traces, as JSON lines: a `trace` line, then a `span` line for each of its spans, with the
 * columns of the store's observations table.
 *
 * A span marked `counted` is in BeeTrace's totals already although its details were lost: it is added
 * to the trace, and the totals stay as they are.
 *
 * A span BeeTrace already has, in the store or in a file, is left as it is and not counted. So
 * running an import again, or part of one after a failure, changes nothing.
 */
import type { Env } from "../env";
import type { ExportTable, ImportItem, ImportState } from "../store/project";
import { gzipText } from "../store/codec";
import {
  addSums,
  dimValues,
  emptyTrace,
  fullPreviews,
  mergeIntoTrace,
  parseJson,
  PREVIEW_CHARS,
  rollupValues,
  shortPreview,
  storedContribution,
  toTraceRow,
  type Contribution,
  type Row,
  type TraceRow,
  type UsageSums,
} from "../store/summary";
import { readIndex, spanGroups, TraceFileWriter, type SpanRow, type TraceIndex } from "../store/trace-files";
import type { MaintenanceMessage } from "../types";

/** Traces up to this size are read together and written side by side; a larger one is streamed alone. */
const GROUP_CHARS = 4_000_000;
const GROUP_TRACES = 40;
const SIDE_BY_SIDE = 5;

interface HistoryTrace {
  trace_id: string;
  name: string | null;
  input: string | null;
  output: string | null;
  /** Characters of content in the spans that follow. */
  chars: number;
}
interface HistorySpan {
  span: SpanRow;
  counted?: boolean;
}
type Line = { trace: HistoryTrace; span?: undefined } | (HistorySpan & { trace?: undefined });

export interface HistoryResult {
  traces: number;
  /** Spans added, and spans BeeTrace already had. */
  added: number;
  known: number;
  tokens: number;
  cost: number;
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<Line> {
  const text = body
    .pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>)
    .pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>);
  let parts: string[] = [];
  for await (const chunk of text as unknown as AsyncIterable<string>) {
    let from = 0;
    for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", from)) {
      parts.push(chunk.slice(from, nl));
      const line = parts.join("");
      parts = [];
      if (line) yield JSON.parse(line) as Line;
      from = nl + 1;
    }
    parts.push(chunk.slice(from));
  }
  if (parts.some(Boolean)) yield JSON.parse(parts.join("")) as Line;
}

/** One trace on its way into a file. */
class TraceImport {
  added = 0;
  known = 0;
  tokens = 0;
  cost = 0;
  private through = 0;
  private readonly rollups: UsageSums = new Map();
  private readonly dims: UsageSums = new Map();

  private constructor(
    private readonly token: string,
    private readonly has: Set<string>,
    private readonly inStore: boolean,
    private readonly row: TraceRow,
    private readonly writer: TraceFileWriter,
  ) {}

  static async open(bucket: R2Bucket, projectId: string, trace: HistoryTrace, state: ImportState): Promise<TraceImport> {
    const has = new Set(state.spanIds);
    let prior: TraceIndex | null = null;
    let row: TraceRow;
    if (state.trace) {
      row = toTraceRow(state.trace);
      if (row.file) {
        prior = await readIndex(bucket, projectId, trace.trace_id, row.file);
        for await (const group of spanGroups(bucket, prior)) for (const s of group) has.add(s.span_id);
        Object.assign(row, fullPreviews(state.trace, prior));
      }
      row.name ||= trace.name;
    } else row = { ...emptyTrace(trace.trace_id), name: trace.name };
    row.input_preview ||= trace.input?.slice(0, PREVIEW_CHARS) || null;
    row.output_preview ||= trace.output?.slice(0, PREVIEW_CHARS) || null;
    return new TraceImport(state.token, has, state.spanIds.length > 0, row, new TraceFileWriter(bucket, projectId, trace.trace_id, prior));
  }

  async add({ span, counted }: HistorySpan): Promise<void> {
    const id = String(span.span_id);
    if (this.has.has(id)) {
      this.known++;
      return;
    }
    if (span.trace_id !== this.row.trace_id) throw new Error(`span ${id} is listed under another trace`);
    this.has.add(id);
    const s = (column: string) => (span[column] ?? null) as string | null;
    const c = storedContribution(span as Row);
    const { input_preview, output_preview } = this.row;
    mergeIntoTrace(
      this.row,
      {
        spanId: id,
        name: String(span.name),
        startTime: Number(span.start_ms),
        endTime: span.end_ms === null ? null : Number(span.end_ms),
        environment: String(span.environment),
        isRoot: Number(span.is_root) === 1,
        traceName: s("trace_name"),
        userId: s("user_id"),
        sessionId: s("session_id"),
        release: s("release"),
        serviceName: s("service_name"),
        model: s("model"),
        input: s("input"),
        output: s("output"),
        tags: parseJson<string[]>(span.tags, []),
        traceInput: null,
        traceOutput: null,
      },
      c,
    );
    // The trace's own input and output, and what BeeTrace showed before, win over a span's.
    if (input_preview) this.row.input_preview = input_preview;
    if (output_preview) this.row.output_preview = output_preview;
    if (!counted) this.count(c);
    this.through = Math.max(this.through, Number(span.start_ms));
    this.added++;
    this.tokens += c.totalTokens;
    this.cost += c.cost;
    await this.writer.add(span);
  }

  private count(c: Contribution): void {
    addSums(this.rollups, JSON.stringify([c.hour, c.model, c.type, c.environment]), rollupValues(c));
    for (const [dim, value] of c.dims) addSums(this.dims, JSON.stringify([c.day, dim, value]), dimValues(c));
  }

  /** Writes the files; null when there was nothing new. */
  async finish(): Promise<ImportItem | null> {
    if (this.added === 0) return null;
    const { file: _f, tags, models, ...row } = this.row;
    const { file } = await this.writer.finish({ ...row, tags: JSON.stringify(tags), models: JSON.stringify(models) });
    const trace = { ...this.row, file };
    // As when a trace is moved: the file has the full previews.
    if (!this.inStore) {
      trace.input_preview = shortPreview(trace.input_preview);
      trace.output_preview = shortPreview(trace.output_preview);
    }
    return { token: this.token, trace, rollups: [...this.rollups], dims: [...this.dims], through: this.through };
  }
}

export async function importHistory(env: Env, msg: Extract<MaintenanceMessage, { kind: "import" }>): Promise<HistoryResult> {
  const bucket = env.TRACES;
  if (!bucket) throw new Error("the TRACES bucket binding is missing");
  const store = env.PROJECT.get(env.PROJECT.idFromName(msg.projectId));
  const object = await bucket.get(msg.key, { range: { offset: msg.offset, length: msg.length } });
  if (!object) throw new Error(`${msg.key} is missing`);

  const result: HistoryResult = { traces: 0, added: 0, known: 0, tokens: 0, cost: 0 };
  let changed = 0;
  const commit = async (imports: TraceImport[], items: (ImportItem | null)[]) => {
    const fresh = items.filter((i) => i !== null);
    if (fresh.length > 0) changed += fresh.length - (await store.importCommit(msg.projectId, fresh)).added;
    for (const t of imports) {
      result.traces++;
      for (const k of ["added", "known", "tokens", "cost"] as const) result[k] += t[k];
    }
  };

  let group: { trace: HistoryTrace; spans: HistorySpan[] }[] = [];
  let groupChars = 0;
  const flush = async () => {
    const now = group;
    group = [];
    groupChars = 0;
    if (now.length === 0) return;
    const states: ImportState[] = await store.importState(now.map((g) => g.trace.trace_id));
    const imports: TraceImport[] = [];
    const items: (ImportItem | null)[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: SIDE_BY_SIDE }, async () => {
        for (let i = next++; i < now.length; i = next++) {
          const t = await TraceImport.open(bucket, msg.projectId, now[i]!.trace, states[i]!);
          for (const span of now[i]!.spans) await t.add(span);
          imports[i] = t;
          items[i] = await t.finish();
        }
      }),
    );
    await commit(imports, items);
  };

  let large: TraceImport | null = null;
  const closeLarge = async () => {
    if (!large) return;
    const t = large;
    large = null;
    await commit([t], [await t.finish()]);
  };
  for await (const line of lines(object.body as ReadableStream<Uint8Array>)) {
    if (line.trace) {
      await closeLarge();
      if (group.length >= GROUP_TRACES || groupChars + line.trace.chars > GROUP_CHARS) await flush();
      if (line.trace.chars > GROUP_CHARS) {
        const [state] = await store.importState([line.trace.trace_id]);
        large = await TraceImport.open(bucket, msg.projectId, line.trace, state!);
      } else {
        group.push({ trace: line.trace, spans: [] });
        groupChars += line.trace.chars;
      }
    } else if (large) await large.add(line);
    else group[group.length - 1]!.spans.push(line);
  }
  await closeLarge();
  await flush();
  // Spans arrived for these meanwhile. The retry finds everything else already there.
  if (changed > 0) throw new Error(`${changed} traces changed while history was added to them`);
  await bucket.put(msg.result, JSON.stringify(result));
  return result;
}

/** Writes the store's tables as gzipped JSON lines: <prefix><table>-<n>.jsonl.gz, then <prefix>done.json. */
export async function exportStore(env: Env, msg: Extract<MaintenanceMessage, { kind: "export" }>): Promise<Record<string, number>> {
  if (!env.TRACES) throw new Error("the TRACES bucket binding is missing");
  const store = env.PROJECT.get(env.PROJECT.idFromName(msg.projectId));
  const counts: Record<string, number> = {};
  for (const table of msg.tables as ExportTable[]) {
    counts[table] = 0;
    let page = 0;
    for (let after: number | null = 0; after !== null; page++) {
      const { rows, next }: { rows: Row[]; next: number | null } = await store.exportPage(table, after);
      if (rows.length > 0) {
        await env.TRACES.put(`${msg.prefix}${table}-${String(page).padStart(5, "0")}.jsonl.gz`, await gzipText(rows.map((r) => JSON.stringify(r)).join("\n")));
      }
      counts[table] += rows.length;
      after = next;
    }
  }
  await env.TRACES.put(`${msg.prefix}done.json`, JSON.stringify(counts));
  return counts;
}
