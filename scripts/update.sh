#!/bin/zsh
# Updates from GitHub's main, for the app (this folder) and the team plugin ($TEAM_DIR, from data/config.json if unset).
#   pull     nothing of yours in the way: fast-forward to origin/main, rebuild, restart
#   prepare  the Maintainer's merge (UPDATE.md): a separate copy of each on update/<stamp> in .update/
#   accept   move your branch to the merged copy, push it (your own branch only), rebuild, restart
#   discard  throw the copy away
# pull and accept refuse while Claude runs or approvals are in progress (restart.sh's check).
set -e
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
# Started by the server (under npm start), npm_config_prefix is set and nvm.sh refuses with exit 11: drop it first.
unset npm_config_prefix
NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && { source "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || true; }
APP="$PWD"
TEAM="${TEAM_DIR:-$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync("data/config.json","utf8")).team?.dir||"")}catch{}')}"
MODE="${1:-pull}"
echo "== update $MODE $(date '+%F %T')"

repos() { echo app "$APP"; [ -n "$TEAM" ] && git -C "$TEAM" remote get-url origin >/dev/null 2>&1 && echo team "$TEAM"; }
# Push only your own branch; main is pushed by its owner, by hand.
push_own() { local b; b=$(git -C "$1" rev-parse --abbrev-ref HEAD); [ "$b" = main ] || git -C "$1" push -q origin "$b" 2>/dev/null || echo "$1: $b not pushed (no write access); it stays on this Mac"; }
rebuild() {
  [ "$1" = "$(git rev-parse HEAD:package-lock.json)" ] || NODE_EXTRA_CA_CERTS="$APP/data/ca.pem" npm ci --no-audit --no-fund
  npm run build
}

case "$MODE" in
  pull)
    CHECK_ONLY=1 scripts/restart.sh
    LOCK=$(git rev-parse HEAD:package-lock.json)
    repos | while read -r name dir; do git -C "$dir" fetch -q origin main && git -C "$dir" merge -q --ff-only origin/main && push_own "$dir"; done
    rebuild "$LOCK"
    scripts/restart.sh ;;
  prepare)
    [ -e .update ] && { echo ".update/ already exists: finish it (accept) or discard it first"; exit 1; }
    STAMP=$(date +%Y%m%d-%H%M)
    mkdir -p .update data/update && echo "$STAMP" > .update/stamp
    repos | while read -r name dir; do
      git -C "$dir" fetch -q origin main
      git -C "$dir" worktree add -q -b "update/$STAMP" "$APP/.update/$name" HEAD
      echo "$name: $APP/.update/$name (update/$STAMP, from $(git -C "$dir" rev-parse --abbrev-ref HEAD)); merge origin/main here"
    done
    ln -s "$APP/node_modules" .update/app/node_modules ;;
  accept)
    STAMP=$(cat .update/stamp)
    CHECK_ONLY=1 scripts/restart.sh
    LOCK=$(git rev-parse HEAD:package-lock.json)
    repos | while read -r name dir; do
      [ -z "$(git -C "$APP/.update/$name" status --porcelain)" ] || { echo "$name: the merged copy has uncommitted changes"; exit 1; }
      git -C "$dir" merge -q --ff-only "update/$STAMP" || { echo "$name: your branch moved since the merge started: discard and update again"; exit 1; }
      push_own "$dir"
    done
    "$0" discard
    rebuild "$LOCK"
    scripts/restart.sh ;;
  discard)
    STAMP=$(cat .update/stamp 2>/dev/null || true)
    repos | while read -r name dir; do
      git -C "$dir" worktree remove --force "$APP/.update/$name" 2>/dev/null || true
      [ -n "$STAMP" ] && git -C "$dir" branch -D "update/$STAMP" -q 2>/dev/null || true
    done
    rm -rf .update data/update/card.json ;;
  *) echo "usage: update.sh pull|prepare|accept|discard"; exit 2 ;;
esac
