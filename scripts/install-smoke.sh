#!/usr/bin/env bash
# Installs this plugin through its marketplace into a throwaway HOME, then runs the
# installed hook entrypoint end to end. Exercises what real users run, not the source tree.
#
# Usage: scripts/install-smoke.sh [marketplace-source]
#   marketplace-source defaults to the current checkout ($PWD).
set -euo pipefail

SOURCE="${1:-$PWD}"
HOME_DIR="$(mktemp -d)"
trap 'rm -rf "$HOME_DIR"' EXIT
export HOME="$HOME_DIR"
export GEARBOX_HISTORY_ENABLED=1
export GEARBOX_HISTORY_DIR="$HOME_DIR/store"

echo "==> marketplace add"
claude plugin marketplace add "$SOURCE"

echo "==> plugin install"
claude plugin install gearbox-history@gearbox -y

INSTALL_PATH="$(claude plugin list --json | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const p = JSON.parse(s).find(x => x.id === "gearbox-history@gearbox");
    if (!p || !p.enabled) { console.error("plugin not installed or not enabled"); process.exit(1); }
    console.log(p.installPath);
  });')"
echo "==> installed at $INSTALL_PATH"

for f in .claude-plugin/plugin.json hooks/hooks.json hooks/run.mjs src/engine.mjs bin/gearbox-history.mjs commands/history.md; do
  [ -e "$INSTALL_PATH/$f" ] || { echo "missing $f in installed plugin"; exit 1; }
done

echo "==> run installed hook: Stop captures a transcript turn"
PROJECTS="$HOME_DIR/.claude/projects/-smoke"
mkdir -p "$PROJECTS"
TRANSCRIPT="$PROJECTS/smoke-session.jsonl"
printf '%s\n' '{"type":"user","uuid":"smoke-1","timestamp":"2026-12-15T00:00:00.000Z","message":{"role":"user","content":"Remember: always use Postgres."}}' > "$TRANSCRIPT"
PAYLOAD="$(node -e 'console.log(JSON.stringify({hook_event_name:"Stop",session_id:"smoke-session",cwd:"/smoke",transcript_path:process.argv[1]}))' "$TRANSCRIPT")"
echo "$PAYLOAD" | node "$INSTALL_PATH/hooks/run.mjs"

echo "==> verify capture"
EVENTS="$GEARBOX_HISTORY_DIR/conversations/smoke-session/events.jsonl"
grep -q "always use Postgres" "$EVENTS" || { echo "capture failed"; exit 1; }

echo "==> verify resume is silent for an uncompacted session"
OUT="$(echo '{"hook_event_name":"SessionStart","session_id":"smoke-session","cwd":"/smoke","source":"resume"}' | node "$INSTALL_PATH/hooks/run.mjs")"
[ -z "$OUT" ] || { echo "unexpected output on plain resume: $OUT"; exit 1; }

echo "==> verify /clear carries over"
OUT="$(echo '{"hook_event_name":"SessionStart","session_id":"smoke-session-2","cwd":"/smoke","source":"clear"}' | node "$INSTALL_PATH/hooks/run.mjs")"
echo "$OUT" | grep -q "always use Postgres" || { echo "clear carry-over failed"; exit 1; }

echo "==> verify no secrets reach disk"
echo '{"type":"user","uuid":"smoke-2","timestamp":"2026-12-15T00:00:01.000Z","message":{"role":"user","content":"key sk-ant-api03-SMOKESECRET000000"}}' >> "$TRANSCRIPT"
echo '{"hook_event_name":"Stop","session_id":"smoke-session","cwd":"/smoke","transcript_path":"'"$TRANSCRIPT"'"}' | node "$INSTALL_PATH/hooks/run.mjs"
if grep -rq "SMOKESECRET" "$GEARBOX_HISTORY_DIR"; then echo "secret leaked to store"; exit 1; fi

echo "==> marketplace install smoke test passed"
