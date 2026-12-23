#!/usr/bin/env python3
"""Prepares Langfuse history for BeeTrace's history import (src/ingest/history.ts).

Reads the ClickHouse tables of a Langfuse server as Parquet and writes, per project, files of
gzipped JSON lines plus plan.jsonl, which has one queue message per line. Then upload the files to
the TRACES bucket under the same names and send the messages to the ingest queue. Sending them twice
is safe. Nothing here talks to Langfuse or to BeeTrace.

  uv run --with duckdb scripts/import-langfuse.py --events 'events_full/*.parquet' \\
      --traces 'traces/*.parquet' --projects projects.json --prefix import/langfuse/ --out out/

projects.json: {"<Langfuse project id>": "<BeeTrace project id>", ...}
--have:    optional Parquet with columns prj, span_id: spans BeeTrace has, left out to save work.
--counted: optional JSON list of span ids that are in BeeTrace's totals but whose details are gone.

Costs and tokens are Langfuse's own. Each span is taken once, in its newest version (event_ts).
Langfuse stores a trace that was sent as such as a pseudo span "t-<trace id>"; that one only gives
the trace its name, input and output.
"""
import argparse, gzip, json, os

import duckdb

CHUNK_TRACES = 200
CHUNK_CHARS = 24_000_000
FILE_BYTES = 120_000_000
BATCH_CHARS = 600_000_000

ap = argparse.ArgumentParser()
for name in ("events", "traces", "projects", "prefix", "out"):
    ap.add_argument(f"--{name}", required=True)
ap.add_argument("--have")
ap.add_argument("--counted")
ap.add_argument("--only", help="comma separated BeeTrace project ids")
args = ap.parse_args()

projects = json.load(open(args.projects))
if args.only:
    projects = {k: v for k, v in projects.items() if v in args.only.split(",")}
counted = set(json.load(open(args.counted))) if args.counted else set()
os.makedirs(args.out, exist_ok=True)

db = duckdb.connect()
db.execute(f"SET memory_limit='8GB'; SET TimeZone='UTC'; SET temp_directory='{args.out}/tmp'")
db.execute(f"CREATE VIEW ev AS SELECT * FROM read_parquet('{args.events}', union_by_name=true) WHERE is_deleted = 0")
db.execute(f"CREATE VIEW tr AS SELECT * FROM read_parquet('{args.traces}', union_by_name=true) WHERE is_deleted = 0")
db.execute("CREATE TABLE have (prj VARCHAR, span_id VARCHAR)")
if args.have:
    db.execute(f"INSERT INTO have SELECT prj, span_id FROM read_parquet('{args.have}')")

SPAN = """
  span_id, trace_id, nullif(parent_span_id, '') AS parent_span_id, coalesce(nullif(name, ''), 'unnamed') AS name, type,
  epoch_us(start_time) / 1000 AS start_ms, epoch_us(end_time) / 1000 AS end_ms, epoch_us(completion_start_time) / 1000 AS completion_start_ms,
  coalesce(nullif(environment, ''), 'default') AS environment, nullif(release, '') AS release, nullif(version, '') AS version,
  nullif(trace_name, '') AS trace_name, nullif(user_id, '') AS user_id, nullif(session_id, '') AS session_id, tags,
  coalesce(nullif(level, ''), 'DEFAULT') AS level, nullif(status_message, '') AS status_message,
  nullif(provided_model_name, '') AS model, model_parameters, usage_details, cost_details, provided_cost_details,
  nullif(usage_pricing_tier_name, '') AS pricing_tier, nullif(input, '') AS input, nullif(output, '') AS output,
  metadata_names, metadata_values, nullif(service_name, '') AS service_name, nullif(scope_name, '') AS scope_name,
  nullif(telemetry_sdk_name, '') AS sdk_name, (parent_span_id = '' OR parent_span_id IS NULL OR is_app_root) AS is_root,
  epoch_ms(created_at) AS ingested_ms
"""


def dumps(v):
    return json.dumps(v, ensure_ascii=False, separators=(",", ":"))


def metadata(names, values):
    out = {}
    for k, v in zip(names or [], values or []):
        if k.startswith("resourceAttributes."):
            k = "resource." + k[len("resourceAttributes."):]
        if v and v[0] in "[{":
            try:
                v = json.loads(v)
            except ValueError:
                pass
        out[k] = v
    return out


def span_line(r):
    usage = {k: int(v) for k, v in (r.pop("usage_details") or {}).items()}
    cost = {k: float(v) for k, v in (r.pop("cost_details") or {}).items()}
    provided = r.pop("provided_cost_details")
    params = r.pop("model_parameters")
    tokens = usage.get("total") or sum(v for k, v in usage.items() if k != "total")
    r.update(
        tags=dumps(r["tags"]) if r["tags"] else None,
        model_parameters=params if params and params != "{}" else None,
        usage=dumps(usage),
        cost=dumps(cost),
        cost_source=("provided" if provided else "calculated") if cost else None,
        total_tokens=tokens,
        total_cost=cost.get("total", 0.0),
        input_chars=len(r["input"] or ""),
        output_chars=len(r["output"] or ""),
        metadata=dumps(metadata(r.pop("metadata_names"), r.pop("metadata_values"))),
        is_root=1 if r["is_root"] else 0,
        raw_key="langfuse-import",
        hash=f"langfuse-{r['ingested_ms']}",
    )
    line = {"span": r}
    if r["span_id"] in counted:
        line["counted"] = True
    return dumps(line), tokens, r["total_cost"]


plan = open(f"{args.out}/plan.jsonl", "a")
for lf, prj in projects.items():
    # The version of each span to take, without its content.
    db.execute(
        """CREATE OR REPLACE TABLE pick AS
           SELECT trace_id, span_id, max(event_ts) AS event_ts, max(coalesce(strlen(input), 0) + coalesce(strlen(output), 0)) + 2000 AS chars
           FROM ev WHERE project_id = ? AND span_id <> 't-' || trace_id
             AND NOT EXISTS (SELECT 1 FROM have h WHERE h.prj = ? AND h.span_id = ev.span_id)
           GROUP BY 1, 2""",
        [lf, prj],
    )
    heads = {
        t: (n, i, o)
        for t, n, i, o in db.execute(
            """SELECT trace_id, max(n), max(i), max(o) FROM (
                 SELECT id AS trace_id, arg_max(name, event_ts) n, left(arg_max(input, event_ts), 2000) i, left(arg_max(output, event_ts), 2000) o
                 FROM tr WHERE project_id = ? GROUP BY 1
                 UNION ALL
                 SELECT trace_id, max(nullif(trace_name, '')), max(CASE WHEN span_id = 't-' || trace_id THEN left(input, 2000) END),
                        max(CASE WHEN span_id = 't-' || trace_id THEN left(output, 2000) END)
                 FROM ev WHERE project_id = ? GROUP BY 1)
               WHERE trace_id IN (SELECT trace_id FROM pick) GROUP BY 1""",
            [lf, lf],
        ).fetchall()
    }
    traces = db.execute("SELECT trace_id, count(*), sum(chars) FROM pick GROUP BY 1 ORDER BY 1").fetchall()
    size = {t: int(c) for t, _, c in traces}
    want = {t: n for t, n, _ in traces}

    out = None
    file_no = 0
    chunk, chunk_traces, chunk_chars, sums = [], 0, 0, [0, 0, 0.0]

    def close_chunk():
        global out, file_no, chunk, chunk_traces, chunk_chars, sums
        if not chunk:
            return
        if out is None or out.tell() > FILE_BYTES:
            if out:
                out.close()
            out = open(f"{args.out}/{prj}-{file_no:03d}.jsonl.gz", "wb")
            file_no += 1
        name = os.path.basename(out.name)
        offset = out.tell()
        out.write(gzip.compress("\n".join(chunk).encode(), 6, mtime=0))
        key = f"{args.prefix}{name}"
        plan.write(
            dumps({
                "message": {"kind": "import", "projectId": prj, "key": key, "offset": offset, "length": out.tell() - offset, "result": f"{key}.{offset}.done"},
                "expect": {"traces": chunk_traces, "spans": sums[0], "tokens": sums[1], "cost": sums[2]},
            }) + "\n"
        )
        chunk, chunk_traces, chunk_chars, sums = [], 0, 0, [0, 0, 0.0]

    # Content is read for a range of trace ids at a time.
    ids = [t for t, _, _ in traces]
    start = total = 0
    while start < len(ids):
        end, chars = start, 0
        while end < len(ids) and (end == start or chars + size[ids[end]] < BATCH_CHARS):
            chars += size[ids[end]]
            end += 1
        cur = db.execute(
            f"""SELECT {SPAN} FROM ev JOIN pick USING (trace_id, span_id, event_ts)
                WHERE project_id = ? AND trace_id >= ? AND trace_id <= ?
                QUALIFY row_number() OVER (PARTITION BY span_id ORDER BY created_at DESC) = 1
                ORDER BY trace_id, start_ms, span_id""",
            [lf, ids[start], ids[end - 1]],
        )
        columns = [d[0] for d in cur.description]
        now, seen = None, 0
        while rows := cur.fetchmany(2000):
            for row in rows:
                r = dict(zip(columns, row))
                t = r["trace_id"]
                if t != now:
                    if now is not None and seen != want[now]:
                        raise SystemExit(f"{prj} {now}: {seen} spans instead of {want[now]}")
                    now, seen = t, 0
                    if chunk_traces >= CHUNK_TRACES or (chunk and chunk_chars + size[t] > CHUNK_CHARS):
                        close_chunk()
                    name, inp, outp = heads.get(t, (None, None, None))
                    chunk.append(dumps({"trace": {"trace_id": t, "name": name or None, "input": inp or None, "output": outp or None, "chars": size[t]}}))
                    chunk_traces += 1
                    chunk_chars += size[t]
                line, tokens, cost = span_line(r)
                chunk.append(line)
                seen += 1
                total += 1
                sums[0] += 1
                sums[1] += tokens
                sums[2] += cost
        if now is not None and seen != want[now]:
            raise SystemExit(f"{prj} {now}: {seen} spans instead of {want[now]}")
        start = end
    close_chunk()
    if out:
        out.close()
    if total != sum(want.values()):
        raise SystemExit(f"{prj}: wrote {total} spans instead of {sum(want.values())}")
    print(prj, len(ids), "traces", total, "spans", flush=True)
plan.close()
