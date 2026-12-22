#!/bin/zsh
# Holistic maintenance passes (server/maintenance.ts, MAINTENANCE.md).
#   scripts/maintenance.sh status   when the next pass is due, and commits since the last one
#   scripts/maintenance.sh done     record a finished pass (counters restart from each repo's HEAD)
set -euo pipefail
cd "$(dirname "$0")/.."
DATA="${ONCALL_DATA_DIR:-$PWD/data}"
case "${1:-}" in
  status) method=GET route=/api/maintenance ;;
  done) method=POST route=/api/maintenance/done ;;
  *) echo "usage: scripts/maintenance.sh status|done" >&2; exit 2 ;;
esac
[[ -r "$DATA/token" ]] || { echo "no token in $DATA — is the console set up?" >&2; exit 1; }
PORT=$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.port||4310))}catch{process.stdout.write("4310")}' "$DATA/config.json")
# The token goes in a header read from a file descriptor, so it never shows up in `ps`.
curl -sS --fail-with-body -X "$method" "http://127.0.0.1:$PORT$route" \
  -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$DATA/token")")
echo
