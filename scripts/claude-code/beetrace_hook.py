#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "langfuse>=4.7,<5",
# ]
# ///
"""
Safety wrapper around the Langfuse Claude Code hook (langfuse/Claude-Observability-Plugin).

The plugin's hook sends each turn in a background exporter, caps the final flush at 5 s and
swallows every export error, so a turn can be logged as "Processed" and still never arrive.
This wrapper runs that hook unchanged (it is loaded from the plugin, so plugin updates still
apply) and adds:

  * Write-ahead spool. Every OTLP request body is written to disk before it is sent and
    deleted only after the server accepts it. Anything left behind (a failed request, a hook
    process killed mid-send) is resent by beetrace_reconcile.py. Span ids are kept, and BeeTrace
    and Langfuse both deduplicate by span id, so a resend never double counts.
  * A longer flush (BEETRACE_FLUSH_CAP_S, default 45 s instead of 5 s).
  * Loud failures. Any failed or unfinished export, a missing plugin hook, or a reconciler
    that has stopped running shows a macOS notification and goes to alerts.log.

Replay mode (used by the reconciler): BEETRACE_SKIP_TRACES=<id,id,...> drops spans of traces
that already arrived, so only missing turns are sent.

Always exits 0: tracing must never break Claude Code.
"""

import importlib.util
import io
import json
import os
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

HOME = Path.home()
HOOK_PATH = Path(
    os.environ.get("BEETRACE_HOOK_PATH")
    or HOME / ".claude/plugins/marketplaces/langfuse-observability/hooks/langfuse_hook.py"
)
STATE_DIR = Path(os.environ.get("BEETRACE_STATE_DIR") or HOME / ".claude/state/beetrace")
SPOOL_DIR = STATE_DIR / "spool"
ALERTS_LOG = STATE_DIR / "alerts.log"
HEARTBEAT = STATE_DIR / "reconcile-heartbeat"
HEARTBEAT_STALE_S = 2 * 3600
FLUSH_CAP_S = float(os.environ.get("BEETRACE_FLUSH_CAP_S") or 45)
SKIP_TRACES = {t.strip().lower() for t in (os.environ.get("BEETRACE_SKIP_TRACES") or "").split(",") if t.strip()}
REPLAY = os.environ.get("BEETRACE_REPLAY") == "1"

failures: list[str] = []
_lock = threading.Lock()


def notify(title: str, message: str) -> None:
    """macOS notification, detached so the hook never waits on it."""
    script = f"display notification {json.dumps(message[:240])} with title {json.dumps(title)} sound name \"Basso\""
    try:
        subprocess.Popen(["osascript", "-e", script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception:
        pass


def alert(title: str, message: str) -> None:
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        with ALERTS_LOG.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "source": "hook", "title": title, "message": message}) + "\n")
    except Exception:
        pass
    notify(title, message)


def fail(msg: str) -> None:
    with _lock:
        failures.append(msg)


def install_spool(session_id: str) -> None:
    from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.trace.export import SpanExportResult

    original = OTLPSpanExporter.export
    public_key = os.environ.get("LANGFUSE_PUBLIC_KEY") or os.environ.get("CC_LANGFUSE_PUBLIC_KEY") or ""

    def export(self, spans):
        if SKIP_TRACES:
            spans = [s for s in spans if format(s.context.trace_id, "032x") not in SKIP_TRACES]
            if not spans:
                return SpanExportResult.SUCCESS
        body_path = meta_path = None
        try:
            body = encode_spans(spans).SerializePartialToString()
            SPOOL_DIR.mkdir(parents=True, exist_ok=True)
            stem = f"{time.time_ns()}-{uuid.uuid4().hex[:8]}"
            body_path, meta_path = SPOOL_DIR / f"{stem}.pb", SPOOL_DIR / f"{stem}.json"
            tmp = SPOOL_DIR / f".{stem}.pb.tmp"
            tmp.write_bytes(body)
            os.replace(tmp, body_path)
            meta = {
                "endpoint": self._endpoint,
                "public_key": public_key,
                "session_id": session_id,
                "spans": len(spans),
                "trace_ids": sorted({format(s.context.trace_id, "032x") for s in spans}),
                "bytes": len(body),
                "created": time.time(),
                "replay": REPLAY,
            }
            meta_path.write_text(json.dumps(meta), encoding="utf-8")
        except Exception as e:
            fail(f"could not spool a batch of {len(spans)} spans ({type(e).__name__}: {e})")
        try:
            result = original(self, spans)
        except Exception as e:
            fail(f"export raised {type(e).__name__}: {e}")
            return SpanExportResult.FAILURE
        if result == SpanExportResult.SUCCESS:
            for p in (body_path, meta_path):
                if p is not None:
                    p.unlink(missing_ok=True)
        else:
            fail(f"export of {len(spans)} spans to {self._endpoint} failed (kept in spool: {body_path.name if body_path else 'NOT SPOOLED'})")
            remember_secret(public_key)
        return result

    OTLPSpanExporter.export = export


def remember_secret(public_key: str) -> None:
    """Put the secret in the login keychain so the reconciler can resend the spool."""
    secret = os.environ.get("LANGFUSE_SECRET_KEY") or os.environ.get("CC_LANGFUSE_SECRET_KEY")
    if not public_key or not secret:
        return
    try:
        subprocess.run(
            ["security", "add-generic-password", "-U", "-s", "beetrace", "-a", public_key, "-w", secret],
            capture_output=True, timeout=10,
        )
    except Exception:
        pass


def capped_flush(langfuse) -> None:
    if langfuse is None:
        return
    done = threading.Event()

    def run():
        try:
            langfuse.flush()
        except Exception as e:
            fail(f"flush raised {type(e).__name__}: {e}")
        try:
            langfuse.shutdown()
        except Exception as e:
            fail(f"shutdown raised {type(e).__name__}: {e}")
        done.set()

    threading.Thread(target=run, daemon=True).start()
    if not done.wait(FLUSH_CAP_S):
        fail(f"export did not finish within {FLUSH_CAP_S:.0f}s; spans still queued are lost until the reconciler replays the session")


def main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except Exception:
        payload = {}
    session_id = str(payload.get("session_id") or payload.get("sessionId") or "")

    if not REPLAY:
        try:
            age = time.time() - HEARTBEAT.stat().st_mtime
            if age > HEARTBEAT_STALE_S:
                alert("BeeTrace reconciler stopped", f"No reconcile run for {age / 3600:.1f} h. Check launchctl list | grep beetrace.")
        except FileNotFoundError:
            alert("BeeTrace reconciler not installed", "Run scripts/claude-code/install.sh in the LangFlare repo.")
        except Exception:
            pass

    if not HOOK_PATH.is_file():
        alert("Claude Code tracing is OFF", f"Langfuse hook missing at {HOOK_PATH}. Nothing from this session is traced.")
        return 0

    try:
        spec = importlib.util.spec_from_file_location("langfuse_hook", HOOK_PATH)
        hook = importlib.util.module_from_spec(spec)
        sys.modules["langfuse_hook"] = hook
        spec.loader.exec_module(hook)
        install_spool(session_id)
        if hasattr(hook, "flush_and_shutdown_langfuse_client"):
            hook.flush_and_shutdown_langfuse_client = capped_flush
        else:
            fail("plugin no longer has flush_and_shutdown_langfuse_client; the 5 s flush cap may apply")
    except Exception as e:
        alert("Claude Code tracing is OFF", f"Could not load the Langfuse hook ({type(e).__name__}: {e}).")
        return 0

    sys.stdin = io.StringIO(raw)
    try:
        hook.main()
    except SystemExit:
        pass
    except Exception as e:
        fail(f"hook crashed: {type(e).__name__}: {e}")

    if failures:
        where = f"session {session_id[:8]}" if session_id else "a session"
        alert(
            "BeeTrace upload failed" + (" (replay)" if REPLAY else ""),
            f"{where}: " + "; ".join(failures[:3]) + ". The reconciler will retry.",
        )
        if REPLAY:
            print(json.dumps({"failures": failures}))
            return 1
    return 0


if __name__ == "__main__":
    try:
        code = main()
    except Exception as e:  # never break Claude Code
        alert("BeeTrace hook wrapper crashed", f"{type(e).__name__}: {e}")
        code = 0
    sys.exit(code)
