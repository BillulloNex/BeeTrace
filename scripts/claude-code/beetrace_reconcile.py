#!/usr/bin/env python3
"""
Makes sure every Claude Code turn on this machine reached BeeTrace, and makes it loud when one didn't.

Runs every 5 minutes from launchd (see install.sh). Standard library only. Each run:

1. Resends the hook spool (~/.claude/state/beetrace/spool): OTLP request bodies that
   beetrace_hook.py saved but the server never accepted. Same span ids, so no double counting.
2. Compares every settled session (no activity for SETTLE_MIN minutes) with BeeTrace:
   token totals from the local transcripts (main + subagents, deduplicated by message and
   request id) against the sum of that session's traces. They must match exactly.
   - BeeTrace short: replays the session through beetrace_hook.py with fresh hook state,
     skipping the traces that already arrived (turn trace ids are deterministic), then checks again.
   - Still short after a replay, or BeeTrace higher than local (double counting): a problem.
3. Problems raise a macOS alert dialog that stays on screen until dismissed (again every
   6 hours while unresolved), plus a notification, plus alerts.log and status.json.
   Repairs raise a notification: something failed, even if it was fixed.

Which sessions belong to which BeeTrace project comes from config.json "rules"
(entrypoint -> public key). Secrets are read from the login keychain (service "beetrace").

  python3 beetrace_reconcile.py              # normal run
  python3 beetrace_reconcile.py --dry-run    # report only: no resend, no replay, no alerts
  python3 beetrace_reconcile.py --status     # print the last status
"""
import argparse
import base64
import fcntl
import glob
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HOME = Path.home()
STATE_DIR = Path(os.environ.get("BEETRACE_STATE_DIR") or HOME / ".claude/state/beetrace")
CONFIG = STATE_DIR / "config.json"
SPOOL_DIR = STATE_DIR / "spool"
STATE_FILE = STATE_DIR / "reconcile-state.json"
STATUS_FILE = STATE_DIR / "status.json"
ALERTS_LOG = STATE_DIR / "alerts.log"
HEARTBEAT = STATE_DIR / "reconcile-heartbeat"
LOCK = STATE_DIR / "reconcile.lock"
PROJECTS_DIR = HOME / ".claude/projects"

SPOOL_GRACE_S = 120          # a live hook may still be sending this batch
SPOOL_PROBLEM_S = 30 * 60    # unsent this long -> problem
REALERT_S = 6 * 3600
INGEST_WAIT_S = 25           # queue -> Durable Object delay before re-checking a replay
UA = "beetrace-reconcile/1"


# ------------------------------------------------------------------ small helpers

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
        return r.stdout.strip() or None if r.returncode == 0 else None
    except Exception:
        return None


def basic(public_key: str, secret: str) -> str:
    return "Basic " + base64.b64encode(f"{public_key}:{secret}".encode()).decode()


def osascript(script: str) -> None:
    try:
        subprocess.Popen(["osascript", "-e", script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception:
        pass


def log_alert(kind: str, title: str, message: str) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with ALERTS_LOG.open("a", encoding="utf-8") as f:
        f.write(json.dumps({"ts": iso(now()), "source": "reconcile", "kind": kind, "title": title, "message": message}) + "\n")


def notify(title: str, message: str) -> None:
    osascript(f'display notification {json.dumps(message[:240])} with title {json.dumps(title)} sound name "Basso"')


def modal(title: str, message: str) -> None:
    osascript(
        f"display alert {json.dumps(title)} message {json.dumps(message[:1500])} as critical "
        f'buttons {{"OK"}} default button "OK"'
    )


# ------------------------------------------------------------------ local transcripts

def usage_total(u: dict) -> int:
    return sum(int(u.get(k) or 0) for k in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))


def scan_session(main: Path) -> dict:
    """Totals for one session: its main transcript plus every subagent transcript under it."""
    files = [main] + [Path(p) for p in glob.glob(str(main.with_suffix("") / "subagents" / "**" / "*.jsonl"), recursive=True)]
    seen, tokens, calls, entrypoint, last_ts = set(), 0, 0, None, None
    mtime = 0.0
    for f in files:
        try:
            mtime = max(mtime, f.stat().st_mtime)
            with f.open(encoding="utf-8", errors="ignore") as fh:
                for line in fh:
                    if '"assistant"' not in line and entrypoint is not None:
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
                    t = usage_total(m.get("usage") or {})
                    if t:
                        tokens += t
                        calls += 1
                    last_ts = r.get("timestamp") or last_ts
        except FileNotFoundError:
            continue
    return {"session_id": main.stem, "path": str(main), "entrypoint": entrypoint, "tokens": tokens, "calls": calls,
            "mtime": mtime, "files": len(files)}


def candidate_sessions(lookback_s: float) -> list:
    cutoff = now() - lookback_s
    out = []
    for p in glob.glob(str(PROJECTS_DIR / "*" / "*.jsonl")):
        main = Path(p)
        try:
            newest = main.stat().st_mtime
            sub = main.with_suffix("") / "subagents"
            if sub.is_dir():
                newest = max([newest] + [Path(s).stat().st_mtime for s in glob.glob(str(sub / "**" / "*.jsonl"), recursive=True)])
        except FileNotFoundError:
            continue
        if newest >= cutoff:
            out.append(main)
    return out


# ------------------------------------------------------------------ BeeTrace

def beetrace_traces(base_url: str, auth: str, session_id: str) -> list:
    url = f"{base_url.rstrip('/')}/api/public/traces?" + urllib.parse.urlencode({"sessionId": session_id, "limit": 500})
    last = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={"Authorization": auth, "User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.loads(r.read().decode())["data"]
            if len(data) >= 500:
                raise RuntimeError("500+ traces in one session; the check cannot see them all")
            return data
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code} {e.read()[:200]!r}"
            if e.code in (401, 403, 404):
                break
        except Exception as e:
            last = f"{type(e).__name__}: {e}"
        time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"BeeTrace query failed: {last}")


def resend_spool(dry_run: bool, problems: list, actions: list) -> None:
    if not SPOOL_DIR.is_dir():
        return
    for meta_path in sorted(SPOOL_DIR.glob("*.json")):
        body_path = meta_path.with_suffix(".pb")
        meta = load_json(meta_path, None)
        if meta is None or not body_path.exists():
            age = now() - meta_path.stat().st_mtime
            if age > SPOOL_GRACE_S:
                problems.append({"key": f"spool-broken:{meta_path.name}", "what": f"Broken spool entry {meta_path.name}"})
            continue
        age = now() - float(meta.get("created") or meta_path.stat().st_mtime)
        if age < SPOOL_GRACE_S:
            continue
        label = f"{meta.get('spans')} spans of session {str(meta.get('session_id'))[:8]} ({age / 60:.0f} min old)"
        if dry_run:
            actions.append(f"would resend {label}")
            continue
        secret = keychain_secret(meta.get("public_key") or "")
        if not secret:
            problems.append({"key": f"spool-nokey:{meta.get('public_key')}",
                             "what": f"Can't resend {label}: no keychain secret for {meta.get('public_key')}"})
            continue
        try:
            req = urllib.request.Request(meta["endpoint"], data=body_path.read_bytes(), method="POST", headers={
                "Authorization": basic(meta["public_key"], secret),
                "Content-Type": "application/x-protobuf",
                "User-Agent": UA,
            })
            with urllib.request.urlopen(req, timeout=60) as r:
                ok = 200 <= r.status < 300
            err = None if ok else f"HTTP {r.status}"
        except urllib.error.HTTPError as e:
            ok, err = False, f"HTTP {e.code}"
        except Exception as e:
            ok, err = False, f"{type(e).__name__}: {e}"
        if ok:
            body_path.unlink(missing_ok=True)
            meta_path.unlink(missing_ok=True)
            actions.append(f"resent {label}")
        elif age > SPOOL_PROBLEM_S:
            problems.append({"key": f"spool:{meta_path.name}", "what": f"Unsent for {age / 60:.0f} min: {label} -> {err}"})


def replay(cfg: dict, rule: dict, secret: str, sess: dict, skip_ids: list) -> tuple:
    payload = json.dumps({"session_id": sess["session_id"], "transcript_path": sess["path"], "hook_event_name": "SessionEnd"})
    with tempfile.TemporaryDirectory(prefix="beetrace-replay-") as hook_state:
        env = {
            "HOME": str(HOME),
            "PATH": os.environ.get("PATH", "/usr/bin:/bin") + ":/opt/homebrew/bin:/usr/local/bin:" + str(HOME / ".local/bin"),
            "LANGFUSE_PUBLIC_KEY": rule["public_key"],
            "LANGFUSE_SECRET_KEY": secret,
            "LANGFUSE_BASE_URL": cfg["base_url"],
            "CC_LANGFUSE_STATE_DIR": hook_state,
            "BEETRACE_REPLAY": "1",
            "BEETRACE_SKIP_TRACES": ",".join(skip_ids),
        }
        if rule.get("tags"):
            env["CC_LANGFUSE_TRACE_TAGS"] = rule["tags"]
        r = subprocess.run([cfg["uv"], "run", "--quiet", "--script", cfg["hook_wrapper"]], input=payload, env=env,
                           capture_output=True, text=True, timeout=600)
        return r.returncode == 0, (r.stdout + r.stderr).strip()[-500:]


# ------------------------------------------------------------------ main

def run(args) -> int:
    cfg = load_json(CONFIG, None)
    if not cfg:
        msg = f"Missing {CONFIG}. Run scripts/claude-code/install.sh in the LangFlare repo."
        print(msg)
        if not args.dry_run:
            modal("BeeTrace reconciler is not configured", msg)
        return 2

    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if not args.dry_run:
        HEARTBEAT.touch()
    state = load_json(STATE_FILE, {"sessions": {}, "alerted": {}})
    problems, actions, repaired = [], [], []
    rules = {r["entrypoint"]: r for r in cfg.get("rules", [])}
    secrets = {}
    for ep, rule in rules.items():
        secrets[ep] = keychain_secret(rule["public_key"])
        if not secrets[ep]:
            problems.append({"key": f"nokey:{rule['public_key']}",
                             "what": f"No keychain secret for {rule['public_key']} ({ep}); sessions can't be checked"})

    resend_spool(args.dry_run, problems, actions)

    checked = ok = skipped_unrouted = unsettled = 0
    settle_s = cfg.get("settle_min", 30) * 60
    pending_verify = []
    for main in candidate_sessions(cfg.get("lookback_days", 7) * 86400):
        sess = scan_session(main)
        if sess["tokens"] == 0:
            continue
        rule = rules.get(sess["entrypoint"])
        if rule is None:
            skipped_unrouted += 1
            continue
        if now() - sess["mtime"] < settle_s:
            unsettled += 1
            continue
        if not secrets.get(sess["entrypoint"]):
            continue
        sid = sess["session_id"]
        prev = state["sessions"].get(sid, {})
        if prev.get("verified_tokens") == sess["tokens"] and prev.get("mtime") == sess["mtime"]:
            ok += 1
            continue
        checked += 1
        auth = basic(rule["public_key"], secrets[sess["entrypoint"]])
        try:
            traces = beetrace_traces(cfg["base_url"], auth, sid)
        except Exception as e:
            problems.append({"key": f"query:{sid}", "what": f"Session {sid[:8]}: {e}"})
            continue
        remote = sum(int(t.get("totalTokens") or 0) for t in traces)
        entry = {"mtime": sess["mtime"], "local": sess["tokens"], "remote": remote, "checked": iso(now())}
        if remote == sess["tokens"]:
            ok += 1
            entry["verified_tokens"] = sess["tokens"]
        elif remote > sess["tokens"]:
            problems.append({"key": f"over:{sid}:{remote}",
                             "what": f"Session {sid[:8]} counted TWICE: BeeTrace {remote:,} vs transcripts {sess['tokens']:,} tokens ({main})"})
        elif args.dry_run:
            actions.append(f"would replay session {sid[:8]}: BeeTrace {remote:,} vs transcripts {sess['tokens']:,}")
        elif prev.get("replayed_for") == sess["tokens"]:
            problems.append({"key": f"short:{sid}:{remote}",
                             "what": f"Session {sid[:8]} still short after replay: BeeTrace {remote:,} vs transcripts {sess['tokens']:,} tokens "
                                     f"(a turn arrived only partly; needs a manual look) ({main})"})
        else:
            ok_run, out = replay(cfg, rule, secrets[sess["entrypoint"]], sess, [t["id"] for t in traces])
            entry["replayed_for"] = sess["tokens"]
            entry["replayed_at"] = iso(now())
            actions.append(f"replayed session {sid[:8]}: was {remote:,} of {sess['tokens']:,} tokens")
            if not ok_run:
                problems.append({"key": f"replay:{sid}", "what": f"Replay of session {sid[:8]} failed: {out}"})
            else:
                pending_verify.append((sess, rule, auth, remote))
        state["sessions"][sid] = {**prev, **entry}

    if pending_verify:
        time.sleep(INGEST_WAIT_S)
        for sess, rule, auth, before in pending_verify:
            sid = sess["session_id"]
            try:
                remote = sum(int(t.get("totalTokens") or 0) for t in beetrace_traces(cfg["base_url"], auth, sid))
            except Exception as e:
                problems.append({"key": f"query:{sid}", "what": f"Session {sid[:8]}: {e}"})
                continue
            state["sessions"][sid]["remote"] = remote
            if remote == sess["tokens"]:
                state["sessions"][sid]["verified_tokens"] = sess["tokens"]
                repaired.append(f"{sid[:8]} ({sess['tokens'] - before:,} tokens)")
            # otherwise the next run sees replayed_for == tokens and raises a problem

    # forget sessions that dropped out of the lookback window
    cutoff = now() - (cfg.get("lookback_days", 7) + 1) * 86400
    state["sessions"] = {k: v for k, v in state["sessions"].items() if (v.get("mtime") or 0) >= cutoff}

    status = {
        "last_run": iso(now()), "ok_sessions": ok, "checked_now": checked, "unsettled": unsettled,
        "unrouted_sessions": skipped_unrouted, "repaired": repaired, "actions": actions,
        "problems": [p["what"] for p in problems],
    }
    if args.dry_run:
        print(json.dumps(status, indent=1))
        return 1 if problems else 0

    save_json(STATUS_FILE, status)
    for a in actions:
        log_alert("action", "BeeTrace reconcile", a)
    if repaired:
        title = "BeeTrace: lost turns recovered"
        msg = f"Replayed {len(repaired)} session(s) that had not fully arrived: " + ", ".join(repaired)
        log_alert("repaired", title, msg)
        notify(title, msg)

    alerted = state.setdefault("alerted", {})
    live_keys = {p["key"] for p in problems}
    due = [p for p in problems if now() - alerted.get(p["key"], 0) > REALERT_S]
    for p in problems:
        log_alert("problem", "BeeTrace problem", p["what"])
    if due:
        for p in due:
            alerted[p["key"]] = now()
        msg = "\n\n".join(p["what"] for p in problems[:8])
        if len(problems) > 8:
            msg += f"\n\n…and {len(problems) - 8} more."
        msg += f"\n\nDetails: {STATUS_FILE}"
        modal(f"BeeTrace: {len(problems)} problem(s) with Claude Code traces", msg)
        notify("BeeTrace problem", problems[0]["what"])
    state["alerted"] = {k: v for k, v in alerted.items() if k in live_keys}
    save_json(STATE_FILE, state)
    print(json.dumps(status))
    return 1 if problems else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--status", action="store_true")
    args = ap.parse_args()
    if args.status:
        print(STATUS_FILE.read_text() if STATUS_FILE.exists() else "no status yet")
        return 0
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with LOCK.open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("another reconcile run is in progress")
            return 0
        try:
            return run(args)
        except Exception as e:
            if not args.dry_run:
                log_alert("problem", "BeeTrace reconciler crashed", f"{type(e).__name__}: {e}")
                modal("BeeTrace reconciler crashed", f"{type(e).__name__}: {e}\n\nNothing is being checked until this is fixed. Log: {STATE_DIR}/reconcile.log")
            raise


if __name__ == "__main__":
    sys.exit(main())
