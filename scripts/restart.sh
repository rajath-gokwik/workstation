#!/bin/zsh
# Restart Workstation: stop the server, start it under caffeinate with the CA bundle, wait for policy ok.
set -e
cd "$(dirname "$0")/.."
# claude lives in ~/.local/bin; a shell without it on PATH made the tool check fail with "spawn claude ENOENT" (30 Nov).
# gh lives in /opt/homebrew/bin; without it every PRs read failed and the board read ran on every poll (14 Dec).
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
# Restarting kills running Claude runs (an Ask reply, a task phase…). Refuse while any is running, unless FORCE=1.
if [ "${FORCE:-0}" != "1" ] && [ -f data/console.db ]; then
  RUNNING=$(sqlite3 -readonly data/console.db "SELECT group_concat(kind || ' (' || COALESCE(owner_type || ' ' || owner_id, '-') || ')', ', ') FROM runs WHERE status = 'running'" 2>/dev/null)
  if [ -n "$RUNNING" ]; then
    echo "not restarting: Claude runs in progress: $RUNNING — wait for them, or FORCE=1 scripts/restart.sh"; exit 3
  fi
  # An approval posts as several short runs with gaps between them (and none before the first spawns): a restart in a
  # gap stopped CHECKOUT-30749's post halfway (5 Dec). Wait for approvals that are queued or executing too.
  POSTING=$(sqlite3 -readonly data/console.db "SELECT group_concat('approval ' || id || ' (issue ' || issue_id || ')', ', ') FROM approvals WHERE status IN ('pending', 'executing')" 2>/dev/null)
  if [ -n "$POSTING" ]; then
    echo "not restarting: posting in progress: $POSTING — wait for it, or FORCE=1 scripts/restart.sh"; exit 3
  fi
fi
# CHECK_ONLY=1: only the checks above (scripts/update.sh runs them before it pulls).
[ "${CHECK_ONLY:-0}" = "1" ] && exit 0
# Only this folder's server (its pid file): another Workstation copy on the Mac keeps running.
OLD=$(cat data/server.pid 2>/dev/null || true)
[ -n "$OLD" ] && kill "$OLD" 2>/dev/null || true
# Wait for it to exit (stopping its Claude runs can take a while): starting early hits its lock.
for i in {1..30}; do [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null || break; sleep 1; done
sleep 1
LOG="${WORKSTATION_LOG:-/tmp/workstation.log}"
NODE_EXTRA_CA_CERTS="$PWD/data/ca.pem" nohup caffeinate -is npm start > "$LOG" 2>&1 &
for i in {1..10}; do [ -s data/token ] && break; sleep 1; done
T=$(cat data/token)
PORT=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync("data/config.json","utf8")).port||4310))}catch{process.stdout.write("4310")}')
for i in {1..40}; do
  if curl -s -H "Authorization: Bearer $T" http://127.0.0.1:$PORT/api/health | grep -q '"policy":"ok"'; then
    echo "Workstation up on http://127.0.0.1:$PORT (policy ok)"; exit 0
  fi
  sleep 3
done
echo "Workstation did not report policy ok in time — see $LOG"; exit 1
