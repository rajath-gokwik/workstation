#!/bin/zsh
# Update a console feedback item from a shell (the Maintainer terminal runs this after committing a fix).
#   scripts/feedback.sh fixed <id> <sha>     mark fixed by that commit
#   scripts/feedback.sh status <id> <open|in_progress|wontfix>
set -euo pipefail
cd "$(dirname "$0")/.."
DATA="${ONCALL_DATA_DIR:-$PWD/data}"
usage() { echo "usage: scripts/feedback.sh fixed <id> <sha> | status <id> <open|in_progress|wontfix>" >&2; exit 2; }
[[ $# -eq 3 ]] || usage
action=$1 id=$2 arg=$3
[[ "$id" =~ '^[0-9]{1,9}$' ]] || { echo "id must be a number" >&2; exit 2; }
case "$action" in
  fixed)
    sha=$(git rev-parse --verify --quiet "${arg}^{commit}" 2>/dev/null || true)
    [[ -n "$sha" ]] || { echo "no such commit: $arg" >&2; exit 2; }
    body="{\"status\":\"fixed\",\"fix_sha\":\"${sha:0:12}\"}" ;;
  status)
    [[ "$arg" =~ '^(open|in_progress|wontfix)$' ]] || usage
    body="{\"status\":\"$arg\"}" ;;
  *) usage ;;
esac
[[ -r "$DATA/token" ]] || { echo "no token in $DATA — is the console set up?" >&2; exit 1; }
PORT=$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.port||4310))}catch{process.stdout.write("4310")}' "$DATA/config.json")
# The token goes in a header read from a file descriptor, so it never shows up in `ps`.
curl -sS --fail-with-body -X POST "http://127.0.0.1:$PORT/api/feedback/$id/status" \
  -H @<(printf 'Authorization: Bearer %s\n' "$(cat "$DATA/token")") \
  -H 'content-type: application/json' --data "$body"
echo
