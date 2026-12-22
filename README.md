# Workstation

Local, single-user console for checkout oncall: work from Jira, #health-channel, #fire-aka-merchant-care and imported
GitHub issues is grouped into incidents, each worked by an interactive Claude Code session in tmux, and nothing is
posted in your name without your click. How it works: `DESIGN.md`. Repo rules: `CLAUDE.md`.

## Install

```sh
gh repo clone rajath-gokwik/workstation ~/workstation
gh repo clone rajath-gokwik/workstation-checkout ~/workstation-teams/checkout   # your team's plugin
~/workstation/scripts/setup.sh ~/workstation-teams/checkout
```

`setup.sh` checks Node/tmux/claude/gh, puts you on your own branch `u/<github-login>` in both clones, builds the CA
bundle, installs, builds, starts and opens **Setup**. There, fill in your Jira/Slack ids and choose the team plugin
folder (a dry run until you untick **Dry run**). Then in Chrome: ⋮ › Cast, save and share › **Install Workstation**
for its own window, Dock icon and badge.

**Your branch.** Change anything with your Maintainer: it commits and pushes to `u/<login>`. `main` is the owner's,
who picks from teammates' branches. When main has something new, the sidebar shows **Update**: with no changes of
your own it fast-forwards; otherwise your Maintainer merges main in next to your work, asks you only the real choices,
and waits for your Accept (`UPDATE.md`).

### With Claude

Paste this into Claude Code (`claude` in any terminal):

```text
Install Workstation on this Mac for me.
1. Check what it needs and install what's missing with Homebrew: Node 22.5 or newer (nvm is fine), tmux, the
   GitHub CLI signed in (gh auth status; if not, ask me to run `! gh auth login`), Google Chrome, and this
   claude CLI. Tell me if KwikScout or the claude.ai Slack and Atlassian connectors are missing.
2. Clone the app and the team plugin:
   gh repo clone rajath-gokwik/workstation ~/workstation
   gh repo clone rajath-gokwik/workstation-checkout ~/workstation-teams/checkout
   If either clone is refused, stop and tell me to ask Rajath for access.
3. Run ~/workstation/scripts/setup.sh ~/workstation-teams/checkout and fix whatever it reports, then rerun it.
4. Find my ids for the Setup page: my Jira accountId (Atlassian connector, atlassianUserInfo) and my Slack member
   id (Slack connector, my own profile). Never print tokens or passwords.
5. Open http://127.0.0.1:4310/#/setup and tell me exactly what to fill in. Leave Dry run ticked.
6. Finish with each Setup check and whether it passed.
```

### By hand

Needs Node 22.5+ (built-in `node:sqlite`), tmux (`brew install tmux`), a signed-in `claude` CLI on PATH
(`~/.local/bin`) with the KwikScout plugin and the claude.ai Slack + Atlassian connectors, `gh` signed in, and Chrome
(report PDFs, Jira attachments).

```sh
# Netskope: npm and the server need the keychain CA bundle on this Mac
mkdir -p data && chmod 700 data
security find-certificate -a -p /Library/Keychains/System.keychain > data/ca.pem
security find-certificate -a -p /System/Library/Keychains/SystemRootCertificates.keychain >> data/ca.pem
security find-certificate -a -p ~/Library/Keychains/login.keychain-db >> data/ca.pem
NODE_EXTRA_CA_CERTS=data/ca.pem npm install
```

`postinstall` restores node-pty's spawn-helper `+x`.

## Run

| | |
|---|---|
| `scripts/restart.sh` | Daily use: stops the server, starts `npm start` under `caffeinate -is` with `data/ca.pem`, waits for policy ok. Refuses (exit 3) while a headless run or a post is in progress; `FORCE=1` overrides. Leaves tmux sessions alone. |
| `scripts/open-console.sh` | Dock launcher: starts the console if it isn't answering, then opens it. |
| `scripts/update.sh` | What Update runs: `pull` (fast-forward), `prepare` / `accept` / `discard` (the Maintainer's merge, UPDATE.md). |
| `npm start` | Serves UI + API on http://127.0.0.1:4310 (run `npm run build` first). Log: `/tmp/workstation.log` when started by restart.sh. |
| `npm run dev` | API on :4310 (auto-restart) + Vite UI on http://127.0.0.1:5173 |
| `npm test` | vitest; claude, tmux, PTYs, gh, the browser and the Keychain are always faked |
| `npm run build` | typecheck + production UI build into `dist/` |

## Config — `data/config.json`

Created with defaults on first start (`server/config.ts`); edit and restart.

- `watcher`: `intervalMinutes` (10), `maxNewInvestigationsPerTick` (5),
  `slackInitialLookbackHours` (3, first run only).
- `guards`: `fiveHourPauseAt` (0.70), `consoleSevenDayShareMax` (0.20) — pause the watcher and automatic session starts.
- `runs.collector|executor|check`: `model`, `maxTurns`, `timeoutSec`.
- `executor.live` (false in code): dry run records the planned calls only; live posts and reads back.
- `sessions`: `workRoot` (`~/oncall-work`), `maxParallel` (3), `idleStopMinutes` (60), `maxLive` (10).
- `me`: `name`, `jiraAccountId`, `slackUserId` (your own comments and posts are never "new activity"; replies assign to you).
- `team.dir`: the team plugin folder (a git repo): `workstation.json` (Jira filter, Slack channels, close paths, test
  recipe, writing style) and its skills (`skills/<oncall>`, `skills/<dev>`, plus shared ones like `writing` and `pages`),
  linked into `~/.claude/skills`; a skill folder of your own with the same name is kept instead. Checkout's is
  `~/workstation-teams/checkout`. The skill dirs follow it.
- `maintenance`: `enabled`, `everyDays` (14), `commitBurst` (60) after `minDays` (4), `idleMinutes` (15) — when the Maintainer is asked for a holistic pass (MAINTENANCE.md).
- `terminals` (optional): `tmuxBin`, `idleAfterSec`, `repoRoots`, `consoleDev` (the Maintainer).
- `data` (optional): `rowCap` (500), `timeoutSec` (30), `agentRowCap` (50), `tunnelIdleMinutes` (10), `runs.assistant`.
- `retentionDays` (14), `policy.initTimeoutSec` (60).

## Files

- `data/` (git-ignored, chmod 700): `console.db`, `token`, `config.json`, `ca.pem`, `sessions/` (hook settings, MCP
  configs), `feedback/<id>.md`, `reports/<id>/`. Inspect with `sqlite3 -readonly data/console.db`.
- Issue workspaces: `~/oncall-work/issues/<id>/`. Attach to any session: `tmux attach -t <name>` (Copy attach command on
  its page).
