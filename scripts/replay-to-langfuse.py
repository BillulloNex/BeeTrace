#!/usr/bin/env python3
"""Replay BeeTrace's raw ingest bodies (R2 bucket langflare-raw) for one project to Langfuse.

Used to backfill Langfuse for projects whose clients sent only to BeeTrace (see
src/ingest/mirror.ts). Langfuse upserts by trace/observation id, so a request replayed
twice does not create duplicates.

  CF_TOKEN=$(pnpm exec wrangler auth token --json | jq -r .token) \\
  LANGFUSE_PUBLIC_KEY=pk-lf-... LANGFUSE_SECRET_KEY=sk-lf-... \\
  python3 scripts/replay-to-langfuse.py --project prj_xxx --until 2026-12-17T00:30:00Z [--dry-run]
"""
import argparse, base64, urllib.error, datetime as dt, json, os, sys, time, urllib.parse, urllib.request

ACCOUNT = "aed09ddf6077b29514def05ed3d5e699"
BUCKET = "langflare-raw"
UA = {"User-Agent": "BeeTrace-replay/1"}


def cf(path, raw=False):
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/r2/buckets/{BUCKET}/{path}",
        headers={"Authorization": f"Bearer {os.environ['CF_TOKEN']}", **UA},
    )
    # Cloudflare's API allows about 1200 requests per 5 minutes; pace to stay under it.
    time.sleep(0.3)
    for attempt in range(8):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read()
            return data if raw else json.loads(data)
        except urllib.error.HTTPError as e:
            if attempt == 7:
                raise
            time.sleep(int(e.headers.get("Retry-After") or 0) or (60 if e.code == 429 else 2 * (attempt + 1)))
        except Exception:
            if attempt == 7:
                raise
            time.sleep(2 * (attempt + 1))


def keys_for(project, since, until):
    """Raw keys look like raw/YYYY/MM/DD/HH/<project>/<epoch ms>-<rand>[.langfuse].(json|pb)."""
    hour = since.replace(minute=0, second=0, microsecond=0)
    while hour <= until:
        prefix = f"raw/{hour:%Y/%m/%d/%H}/{project}/"
        cursor = None
        while True:
            q = {"prefix": prefix, "per_page": 1000}
            if cursor:
                q["cursor"] = cursor
            d = cf("objects?" + urllib.parse.urlencode(q))
            for o in d.get("result") or []:
                ms = int(o["key"].rsplit("/", 1)[1].split("-", 1)[0])
                if since.timestamp() * 1000 <= ms <= until.timestamp() * 1000:
                    yield o["key"]
            info = d.get("result_info") or {}
            if not info.get("is_truncated"):
                break
            cursor = info["cursor"]
        hour += dt.timedelta(hours=1)


def send(base, auth, key, body):
    gz = body[:2] == b"\x1f\x8b"
    if key.endswith(".langfuse.json"):
        path, ctype = "/api/public/ingestion", "application/json"
    elif key.endswith(".json"):
        path, ctype = "/api/public/otel/v1/traces", "application/json"
    else:
        path, ctype = "/api/public/otel/v1/traces", "application/x-protobuf"
    headers = {"Authorization": auth, "Content-Type": ctype, **UA}
    if gz:
        headers["Content-Encoding"] = "gzip"
    req = urllib.request.Request(base + path, data=body, headers=headers, method="POST")
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status
        except urllib.error.HTTPError as e:
            if e.code < 500 or attempt == 4:
                return e.code
        except Exception:
            if attempt == 4:
                return -1
        time.sleep(2 * (attempt + 1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--since", default="2026-12-02T00:00:00Z")
    ap.add_argument("--until", required=True)
    ap.add_argument("--base", default="https://fuse.beenex.cloud")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--done-file", help="keys already sent are listed here and skipped on a rerun")
    a = ap.parse_args()
    parse = lambda s: dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    since, until = parse(a.since), parse(a.until)
    auth = "Basic " + base64.b64encode(
        f"{os.environ['LANGFUSE_PUBLIC_KEY']}:{os.environ['LANGFUSE_SECRET_KEY']}".encode()
    ).decode()
    sent = failed = 0
    done = set(open(a.done_file).read().split()) if a.done_file and os.path.exists(a.done_file) else set()
    log = open(a.done_file, "a") if a.done_file and not a.dry_run else None
    for key in keys_for(a.project, since, until):
        if key in done:
            continue
        if a.dry_run:
            sent += 1
            continue
        status = send(a.base, auth, key, cf("objects/" + urllib.parse.quote(key, safe=""), raw=True))
        if status in (200, 201, 207):
            sent += 1
            if log:
                log.write(key + "\n")
                log.flush()
        else:
            failed += 1
            print(f"FAIL {status} {key}", file=sys.stderr)
        if (sent + failed) % 200 == 0:
            print(f"{sent + failed} done ({failed} failed)", file=sys.stderr)
    print(json.dumps({"project": a.project, "sent" if not a.dry_run else "would_send": sent, "failed": failed}))


if __name__ == "__main__":
    main()
