# Workstation

**Your oncall and dev day in one window.** Jira tickets, Slack escalations, code reviews and your own tasks each get a
real Claude Code session that does the digging, and nothing goes out in your name until you click.

![Home: only what needs you right now](docs/screens/home.png)

## What you get

| Page | What it's for |
|---|---|
| **Home** | Only what needs you now: a session waiting, a review to post, a permission to give, a reply to approve |
| **Issues** | Your oncall queue. Jira and Slack (#health, #fire) merged into incidents, no duplicates |
| **Incident** | The answer first (what, why, who it hits), with the reply already drafted. Edit, Approve, it posts and reads back |
| **Tasks** | Named dev sessions from a description or a Jira key; they resume after a shutdown. PRs with CI and Diff |
| **Reviews** | PRs waiting on you. One click starts a review session; tick the findings you agree with, Post |
| **Data** | Your databases, read-only on prod, with an assistant that writes the SQL |
| **Machine** | Keeps your Mac from freezing: sessions wait or pause when memory runs low |
| **Maintainer** | A Claude Code session that works on Workstation itself: report a problem from any page and it fixes it |

<table>
<tr><td><img src="docs/screens/issues.png" alt="Issues"></td><td><img src="docs/screens/incident.png" alt="An incident with drafted replies"></td></tr>
<tr><td align="center"><sub>Issues: Jira and Slack in one queue</sub></td><td align="center"><sub>An incident: the answer and the reply, ready to approve</sub></td></tr>
<tr><td><img src="docs/screens/session.png" alt="A session asking permission"></td><td><img src="docs/screens/review.png" alt="A code review"></td></tr>
<tr><td align="center"><sub>Sessions ask before anything in your name: Allow or Deny</sub></td><td align="center"><sub>Reviews: tick the findings, post one GitHub review</sub></td></tr>
</table>

## Install

You need access to this repo and to your team's plugin (ask Rajath), and a Mac with Claude Code signed in.
Open a terminal, run `claude` and paste:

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

Keep **Dry run** ticked while you try it: nothing gets posted. For its own window and Dock badge, open it in Chrome and
choose ⋮ › Cast, save and share › **Install Workstation**.

<details><summary>Install by hand</summary>

```sh
gh repo clone rajath-gokwik/workstation ~/workstation
gh repo clone rajath-gokwik/workstation-checkout ~/workstation-teams/checkout   # your team's plugin
~/workstation/scripts/setup.sh ~/workstation-teams/checkout
```

`setup.sh` checks Node/tmux/claude/gh, puts you on your own branch, builds the CA bundle, installs, builds, starts and
opens **Setup**. Needs Node 22.5+ (built-in `node:sqlite`), tmux, a signed-in `claude` CLI with the KwikScout plugin
and the claude.ai Slack + Atlassian connectors, `gh` signed in, and Chrome. On a Mac behind Netskope, npm needs the
keychain CA bundle: `setup.sh` builds it into `data/ca.pem`.
</details>

## Make it yours

![Maintainer](docs/screens/maintainer.png)

Ask your **Maintainer** for any change: it builds it, tests it and commits to your own branch.

```mermaid
flowchart LR
  you["Your Maintainer"] -->|commits| b["u/your-login"]
  b -->|Review, pick what's good| main["main"]
  main -->|Update| you
```

- **Your branch** (`u/<github-login>`) is yours to change. `main` is the owner's, who picks the best of everyone's
  branches.
- **Update** appears in the sidebar when main has something new. With no changes of your own it's a plain pull.
  Otherwise your Maintainer merges main in next to your work, in a separate copy, runs every test, asks you only
  the real choices and waits for your **Accept** (`UPDATE.md`).

## Reference

### Run

| | |
|---|---|
| `scripts/restart.sh` | Daily use: stops the server, starts `npm start` under `caffeinate -is` with `data/ca.pem`, waits for policy ok. Refuses (exit 3) while a headless run or a post is in progress; `FORCE=1` overrides. Leaves tmux sessions alone. |
| `scripts/open-console.sh` | Dock launcher: starts the console if it isn't answering, then opens it. |
| `scripts/update.sh` | What Update runs: `pull` (fast-forward), `prepare` / `accept` / `discard` (the Maintainer's merge, UPDATE.md). |
| `npm start` | Serves UI + API on http://127.0.0.1:4310 (run `npm run build` first). Log: `/tmp/workstation.log` when started by restart.sh. |
| `npm run dev` | API on :4310 (auto-restart) + Vite UI on http://127.0.0.1:5173 |
| `npm test` | vitest; claude, tmux, PTYs, gh, the browser and the Keychain are always faked |
| `npm run build` | typecheck + production UI build into `dist/` |

### Config — `data/config.json`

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

### Files

- `data/` (git-ignored, chmod 700): `console.db`, `token`, `config.json`, `ca.pem`, `sessions/` (hook settings, MCP
  configs), `feedback/<id>.md`, `reports/<id>/`. Inspect with `sqlite3 -readonly data/console.db`.
- Issue workspaces: `~/oncall-work/issues/<id>/`. Attach to any session: `tmux attach -t <name>` (Copy attach command on
  its page).
