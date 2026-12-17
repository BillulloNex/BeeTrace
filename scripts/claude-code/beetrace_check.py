#!/usr/bin/env python3
"""
Checks that every Claude Code turn on this machine reached BeeTrace, and makes it loud when one didn't.

Read-only: it never sends, re-sends or changes anything, so a failure stays visible as evidence.

Runs every 5 minutes from launchd (see install.sh). Standard library only. For every session idle for
`settle_min` minutes within `lookback_days`, it compares:

  - tokens in the local transcripts (main + subagents, deduplicated by message and request id), with
  - the sum of that session's traces in BeeTrace (GET /api/public/traces?sessionId=).

They must match exactly. BeeTrace lower = turns lost; higher = counted twice. Either one, a failed
BeeTrace query, a missing key or the check itself crashing is a problem: a macOS alert dialog that
stays until dismissed, plus a notification, alerts.log and status.json. A problem alerts again every
6 hours until it's fixed or acknowledged with --ack.

Which sessions belong to which BeeTrace project comes from config.json "rules"
(transcript entrypoint -> public key). Secrets come from the login keychain (service "beetrace").

  python3 beetrace_check.py            # normal run
  python3 beetrace_check.py --dry-run  # print the result only: no alerts, no state
  python3 beetrace_check.py --status   # print the last result
  python3 beetrace_check.py --ack      # stop re-alerting the current problems (new ones still alert)
"""
import argparse
import base64
import fcntl
import glob
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HOME = Path.home()
STATE_DIR = Path(os.environ.get("BEETRACE_STATE_DIR") or HOME / ".claude/state/beetrace")
CONFIG = STATE_DIR / "config.json"
STATE_FILE = STATE_DIR / "check-state.json"
STATUS_FILE = STATE_DIR / "status.json"
ALERTS_LOG = STATE_DIR / "alerts.log"
LOCK = STATE_DIR / "check.lock"
PROJECTS_DIR = HOME / ".claude/projects"
REALERT_S = 6 * 3600
UA = "beetrace-check/1"


def now() -> float:
    return time.time()


def iso(ts: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(ts))


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def save_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, sort_keys=True), encoding="utf-8")
    os.replace(tmp, path)


def keychain_secret(public_key: str):
    try:
        r = subprocess.run(["security", "find-generic-password", "-s", "beetrace", "-a", public_key, "-w"],
                           capture_output=True, text=True, timeout=15)
    except Exception:
        return None
    return (r.stdout.strip() or None) if r.returncode == 0 else None


def osascript(script: str) -> None:
    try:
        subprocess.Popen(["osascript", "-e", script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception:
        pass


def alert(title: str, message: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with ALERTS_LOG.open("a", encoding="utf-8") as f:
        f.write(json.dumps({"ts": iso(now()), "title": title, "message": message}) + "\n")
    osascript(f'display notification {json.dumps(message[:240])} with title {json.dumps(title)} sound name "Basso"')
    osascript(f"display alert {json.dumps(title)} message {json.dumps(message[:1500])} as critical "
              f'buttons {{"OK"}} default button "OK"')


# ------------------------------------------------------------------ local transcripts

def usage_total(u: dict) -> int:
    return sum(int(u.get(k) or 0) for k in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))


def session_files(main: Path) -> list:
    return [main] + [Path(p) for p in glob.glob(str(main.with_suffix("") / "subagents" / "**" / "*.jsonl"), recursive=True)]


def scan_session(main: Path) -> dict:
    """Token total for one session: its main transcript plus every subagent transcript under it."""
    seen, tokens, entrypoint, mtime = set(), 0, None, 0.0
    for f in session_files(main):
        try:
            mtime = max(mtime, f.stat().st_mtime)
            with f.open(encoding="utf-8", errors="ignore") as fh:
                for line in fh:
                    if entrypoint is not None and '"assistant"' not in line:
                        continue
                    try:
                        r = json.loads(line)
                    except Exception:
                        continue
                    if entrypoint is None and f == main and r.get("entrypoint"):
                        entrypoint = r["entrypoint"]
                    if r.get("type") != "assistant":
                        continue
                    m = r.get("message") or {}
                    key = (m.get("id"), r.get("requestId"))
                    if key in seen:
                        continue
                    seen.add(key)
                    tokens += usage_total(m.get("usage") or {})
        except FileNotFoundError:
            continue
    return {"session_id": main.stem, "path": str(main), "entrypoint": entrypoint, "tokens": tokens, "mtime": mtime}


def recent_sessions(lookback_s: float) -> list:
    cutoff = now() - lookback_s
    out = []
    for p in glob.glob(str(PROJECTS_DIR / "*" / "*.jsonl")):
        main = Path(p)
        try:
            newest = max(f.stat().st_mtime for f in session_files(main))
        except (FileNotFoundError, ValueError):
            continue
        if newest >= cutoff:
            out.append(main)
    return out


# ------------------------------------------------------------------ BeeTrace

def beetrace_tokens(base_url: str, auth: str, session_id: str) -> tuple:
    """(total tokens, trace count) for one session."""
    url = f"{base_url.rstrip('/')}/api/public/traces?" + urllib.parse.urlencode({"sessionId": session_id, "limit": 500})
    last = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"Authorization": auth, "User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.loads(r.read().decode())["data"]
            if len(data) >= 500:
                raise RuntimeError("500+ traces in one session; this check can't see them all")
            return sum(int(t.get("totalTokens") or 0) for t in data), len(data)
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}"
            if e.code in (401, 403, 404):
                break
        except RuntimeError:
            raise
        except Exception as e:
            last = f"{type(e).__name__}: {e}"
        time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"BeeTrace query failed: {last}")


# ------------------------------------------------------------------ main

def check(cfg: dict, state: dict) -> dict:
    problems, ok, checked, unsettled, unrouted = [], 0, 0, 0, 0
    rules = {r["entrypoint"]: r for r in cfg.get("rules", [])}
    auth = {}
    for ep, rule in rules.items():
        secret = keychain_secret(rule["public_key"])
        if secret:
            auth[ep] = "Basic " + base64.b64encode(f"{rule['public_key']}:{secret}".encode()).decode()
        else:
            problems.append({"key": f"nokey:{rule['public_key']}",
                             "what": f"No keychain secret for {rule['public_key']}: {ep} sessions are not being checked."})
    settle_s = cfg.get("settle_min", 30) * 60
    verified = state.setdefault("verified", {})
    for main in recent_sessions(cfg.get("lookback_days", 7) * 86400):
        sess = scan_session(main)
        sid = sess["session_id"]
        if sess["tokens"] == 0:
            continue
        if sess["entrypoint"] not in rules:
            unrouted += 1
            continue
        if now() - sess["mtime"] < settle_s:
            unsettled += 1
            continue
        if sess["entrypoint"] not in auth:
            continue
        if verified.get(sid) == [sess["tokens"], sess["mtime"]]:
            ok += 1
            continue
        checked += 1
        try:
            remote, traces = beetrace_tokens(cfg["base_url"], auth[sess["entrypoint"]], sid)
        except Exception as e:
            problems.append({"key": f"query:{sid}", "what": f"Session {sid}: {e}"})
            continue
        local = sess["tokens"]
        if remote == local:
            ok += 1
            verified[sid] = [local, sess["mtime"]]
            continue
        verified.pop(sid, None)
        kind = "MISSING from BeeTrace" if remote < local else "COUNTED TWICE in BeeTrace"
        problems.append({
            "key": f"mismatch:{sid}:{local}:{remote}",
            "what": f"Session {sid} {kind}: transcripts {local:,} tokens, BeeTrace {remote:,} ({traces} traces). {sess['path']}",
        })
    cutoff = now() - (cfg.get("lookback_days", 7) + 1) * 86400
    state["verified"] = {k: v for k, v in verified.items() if v[1] >= cutoff}
    return {"last_run": iso(now()), "ok_sessions": ok, "checked_now": checked, "still_active": unsettled,
            "not_routed_to_beetrace": unrouted, "problems": problems}


def run(args) -> int:
    cfg = load_json(CONFIG, None)
    if not cfg:
        msg = f"Missing {CONFIG}. Run scripts/claude-code/install.sh in the LangFlare repo."
        print(msg)
        if not (args.dry_run or args.ack):
            alert("BeeTrace check is not configured", msg)
        return 2
    state = load_json(STATE_FILE, {})
    result = check(cfg, state)
    problems = result["problems"]
    if args.dry_run:
        print(json.dumps({**result, "problems": [p["what"] for p in problems]}, indent=1))
        return 1 if problems else 0

    acked = state.setdefault("acked", {})
    alerted = state.setdefault("alerted", {})
    live = {p["key"] for p in problems}
    if args.ack:
        for k in live:
            acked[k] = iso(now())
        print(f"acknowledged {len(live)} problem(s)")
    due = [p for p in problems if p["key"] not in acked and now() - alerted.get(p["key"], 0) > REALERT_S]
    if due:
        for p in due:
            alerted[p["key"]] = now()
        msg = "\n\n".join(p["what"] for p in due[:6])
        if len(due) > 6:
            msg += f"\n\n…and {len(due) - 6} more."
        msg += f"\n\nAll details: {STATUS_FILE}\nTo stop repeats: python3 {Path(__file__).resolve()} --ack"
        alert(f"BeeTrace: {len(due)} Claude Code session(s) don't match", msg)
    state["alerted"] = {k: v for k, v in alerted.items() if k in live}
    state["acked"] = {k: v for k, v in acked.items() if k in live}
    save_json(STATE_FILE, state)
    save_json(STATUS_FILE, {**result, "problems": [p["what"] for p in problems],
                            "acknowledged": len([k for k in live if k in state["acked"]])})
    print(json.dumps({k: v for k, v in result.items() if k != "problems"} | {"problems": len(problems)}))
    return 1 if problems else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--status", action="store_true")
    ap.add_argument("--ack", action="store_true")
    args = ap.parse_args()
    if args.status:
        print(STATUS_FILE.read_text() if STATUS_FILE.exists() else "no status yet")
        return 0
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with LOCK.open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("another check is running")
            return 0
        try:
            return run(args)
        except Exception as e:
            if not args.dry_run:
                alert("BeeTrace check crashed", f"{type(e).__name__}: {e}\n\nNothing is being checked until this is fixed.")
            raise


if __name__ == "__main__":
    sys.exit(main())
