#!/bin/zsh
# First install from a clone (README): check the tools, put you on your own branch, install, build, start, and open
# the Setup page. Usage: scripts/setup.sh [team plugin clone]. Safe to re-run. Nothing posts anywhere: the watcher starts off and replies stay dry-run until executor.live.
set -e
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh" >/dev/null 2>&1

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1 — $2"; exit 1; }; }
need node "install Node 22.5+ (nvm install 22)"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)' || { echo "Node $(node -v) is too old: need 22.5+"; exit 1; }
need tmux "brew install tmux"
need claude "install Claude Code and sign in (claude)"
need gh "brew install gh && gh auth login"

# Your own branch, u/<github-login>, for the app and the team plugin: your Maintainer pushes there and main stays the
# owner's (UPDATE.md). The repo's admins stay on main.
own_branch() {
  [ "$(git -C "$1" rev-parse --abbrev-ref HEAD)" = main ] || return 0
  local repo; repo=$(git -C "$1" remote get-url origin 2>/dev/null | sed -E 's#.*github\.com[:/]##; s#\.git$##') || return 0
  [ -n "$repo" ] || return 0
  [ "$(gh repo view "$repo" --json viewerPermission -q .viewerPermission 2>/dev/null)" = ADMIN ] && return 0
  local b="u/$(gh api user -q .login)"
  # An existing branch of yours (here or on GitHub) is reused, never reset.
  git -C "$1" fetch -q origin "$b" 2>/dev/null || true
  git -C "$1" checkout -q "$b" 2>/dev/null || git -C "$1" checkout -q -b "$b"
  echo "$1: on your branch $b"
  # On a repo you can't write to, the branch stays on this Mac.
  git -C "$1" push -q -u origin "$b" 2>/dev/null || echo "$1: $b not pushed (no write access to $repo); it stays on this Mac"
}
own_branch "$PWD"
[ -n "${1:-}" ] && own_branch "$1"

mkdir -p data && chmod 700 data
# Behind Netskope npm and the server need the Mac's CA bundle; harmless elsewhere.
if [ ! -s data/ca.pem ]; then
  { security find-certificate -a -p /Library/Keychains/System.keychain
    security find-certificate -a -p /System/Library/Keychains/SystemRootCertificates.keychain
    security find-certificate -a -p ~/Library/Keychains/login.keychain-db; } > data/ca.pem 2>/dev/null || true
fi
# A copied data/ folder would bring someone else's token and database: start clean (a config you wrote is fine).
for f in token console.db; do
  if [ -e "data/$f" ] && [ ! -e data/.installed ]; then echo "data/$f came with the copy — remove data/ (except ca.pem) and re-run"; exit 1; fi
done

NODE_EXTRA_CA_CERTS="$PWD/data/ca.pem" npm install --no-audit --no-fund
npm run build
touch data/.installed
scripts/restart.sh
PORT=$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync("data/config.json","utf8")).port||4310))}catch{process.stdout.write("4310")}')
[ -n "${NO_OPEN:-}" ] || open "http://127.0.0.1:$PORT/#/setup"
