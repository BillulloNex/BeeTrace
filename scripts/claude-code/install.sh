#!/bin/sh
# Installs the read-only BeeTrace check for Claude Code on this Mac. Safe to run again (updates in place).
#
#   1. Copies beetrace_check.py to ~/.claude/beetrace/.
#   2. Puts the t3code project's secret in the login keychain (service "beetrace") so the check can query BeeTrace.
#   3. Writes ~/.claude/state/beetrace/config.json and a launchd agent that runs the check every 5 min.
#
# The t3code key comes from T3_LANGFUSE_PUBLIC_KEY/T3_LANGFUSE_SECRET_KEY (set inside a T3 Claude
# session), else ~/.cursor/langfuse-t3code.env (Mac mini, Lenovo). Nothing about tracing itself changes.
set -eu

SRC=$(cd "$(dirname "$0")" && pwd)
DEST="$HOME/.claude/beetrace"
STATE="$HOME/.claude/state/beetrace"
BASE_URL="${BEETRACE_BASE_URL:-https://trace.beenex.company}"
LABEL="company.beenex.beetrace-check"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$DEST" "$STATE" "$HOME/Library/LaunchAgents"
cp "$SRC/beetrace_check.py" "$DEST/"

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

PY=$(command -v python3)
PK="$PK" BASE_URL="$BASE_URL" STATE="$STATE" "$PY" - <<'EOF'
import json, os
from pathlib import Path
path = Path(os.environ["STATE"]) / "config.json"
try:
    cfg = json.loads(path.read_text())
except Exception:
    cfg = {}
cfg = {k: v for k, v in cfg.items() if k in ("settle_min", "lookback_days")}
cfg.update({
    "base_url": os.environ["BASE_URL"],
    "rules": [{"entrypoint": "t3-code", "public_key": os.environ["PK"]}],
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
  <array><string>$PY</string><string>$DEST/beetrace_check.py</string></array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$STATE/check.log</string>
  <key>StandardErrorPath</key><string>$STATE/check.log</string>
</dict>
</plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. Last result: $PY $DEST/beetrace_check.py --status"
