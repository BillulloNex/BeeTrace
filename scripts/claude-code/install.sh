#!/bin/sh
# Installs the BeeTrace safety net for Claude Code on this Mac. Safe to run again (it updates in place).
#
#   1. Copies beetrace_hook.py and beetrace_reconcile.py to ~/.claude/beetrace/.
#      ~/.claude/hooks/langfuse_t3_router.sh runs the wrapper when it exists.
#   2. Puts the t3code project's secret (and the Langfuse key from ~/.claude/settings.json `env`)
#      in the login keychain, service "beetrace", so the reconciler can query and resend.
#   3. Writes ~/.claude/state/beetrace/config.json and a launchd agent that runs the reconciler every 5 min.
#
# The t3code key is taken from T3_LANGFUSE_PUBLIC_KEY/T3_LANGFUSE_SECRET_KEY (set inside a T3 Claude
# session), else ~/.cursor/langfuse-t3code.env (Mac mini, Lenovo).
set -eu

SRC=$(cd "$(dirname "$0")" && pwd)
DEST="$HOME/.claude/beetrace"
STATE="$HOME/.claude/state/beetrace"
BASE_URL="${BEETRACE_BASE_URL:-https://trace.beenex.company}"
LABEL="company.beenex.beetrace-reconcile"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$DEST" "$STATE" "$HOME/Library/LaunchAgents"
cp "$SRC/beetrace_hook.py" "$SRC/beetrace_reconcile.py" "$DEST/"

PK="${T3_LANGFUSE_PUBLIC_KEY:-}"
SK="${T3_LANGFUSE_SECRET_KEY:-}"
if [ -z "$PK" ] && [ -r "$HOME/.cursor/langfuse-t3code.env" ]; then
  PK=$(sh -c '. "$HOME/.cursor/langfuse-t3code.env"; printf %s "${LANGFUSE_CURSOR_PUBLIC_KEY:-}"')
  SK=$(sh -c '. "$HOME/.cursor/langfuse-t3code.env"; printf %s "${LANGFUSE_CURSOR_SECRET_KEY:-}"')
fi
if [ -z "$PK" ]; then
  echo "No t3code key found (T3_LANGFUSE_PUBLIC_KEY or ~/.cursor/langfuse-t3code.env)." >&2
  exit 1
fi
if [ -n "$SK" ]; then
  security add-generic-password -U -s beetrace -a "$PK" -l "BeeTrace $PK" -w "$SK"
fi
if ! security find-generic-password -s beetrace -a "$PK" >/dev/null 2>&1; then
  echo "No secret for $PK in the keychain. Run again with T3_LANGFUSE_SECRET_KEY set." >&2
  exit 1
fi

# Langfuse key used by non-T3 sessions, so spooled uploads to it can be resent too.
python3 - <<'EOF'
import json, subprocess
from pathlib import Path
try:
    env = json.loads((Path.home() / ".claude/settings.json").read_text()).get("env", {})
except Exception:
    env = {}
pk, sk = env.get("LANGFUSE_PUBLIC_KEY"), env.get("LANGFUSE_SECRET_KEY")
if pk and sk:
    subprocess.run(["security", "add-generic-password", "-U", "-s", "beetrace", "-a", pk, "-l", f"BeeTrace {pk}", "-w", sk], check=True)
EOF

UV=""
for c in "$(command -v uv 2>/dev/null || true)" /opt/homebrew/bin/uv /usr/local/bin/uv "$HOME/.local/bin/uv" "$HOME/.cargo/bin/uv"; do
  if [ -n "$c" ] && [ -x "$c" ]; then UV="$c"; break; fi
done
[ -n "$UV" ] || { echo "uv not found; install it (https://docs.astral.sh/uv/)." >&2; exit 1; }
PY=$(command -v python3)

PK="$PK" BASE_URL="$BASE_URL" UV="$UV" DEST="$DEST" STATE="$STATE" python3 - <<'EOF'
import json, os
from pathlib import Path
path = Path(os.environ["STATE"]) / "config.json"
try:
    cfg = json.loads(path.read_text())
except Exception:
    cfg = {}
cfg.update({
    "base_url": os.environ["BASE_URL"],
    "uv": os.environ["UV"],
    "hook_wrapper": str(Path(os.environ["DEST"]) / "beetrace_hook.py"),
    "rules": [{"entrypoint": "t3-code", "public_key": os.environ["PK"], "tags": "t3code"}],
})
cfg.setdefault("settle_min", 30)
cfg.setdefault("lookback_days", 7)
path.write_text(json.dumps(cfg, indent=1) + "\n")
EOF

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$PY</string><string>$DEST/beetrace_reconcile.py</string></array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$STATE/reconcile.log</string>
  <key>StandardErrorPath</key><string>$STATE/reconcile.log</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin</string></dict>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

if ! grep -q "beetrace_hook.py" "$HOME/.claude/hooks/langfuse_t3_router.sh" 2>/dev/null; then
  echo "WARNING: ~/.claude/hooks/langfuse_t3_router.sh does not run ~/.claude/beetrace/beetrace_hook.py yet." >&2
fi
echo "Installed. Reconciler: launchctl list | grep beetrace; status: $PY $DEST/beetrace_reconcile.py --status"
