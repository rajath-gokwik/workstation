# Workstation — design (as built)

The one design doc. It describes the system as the code is now; where it and the code disagree, the code wins — fix
this file. It replaces PLAN.md, PRODUCT.md, ENGINEERING.md, TASKS-PLAN.md, DESIGN-v3.md, DESIGN-v4.md and SPIKE.md,
deleted after commit `3e02853` (`git show 3e02853:PLAN.md` etc. for the history). Setup and running: `README.md`.
Repo rules: `CLAUDE.md`.

## What it is

A developer's local checkout-oncall console (owner: Rajath): a Node server on `127.0.0.1:4310` (Fastify, `node:sqlite`, tsx) plus a React
UI (Vite). Oncall work arrives (Jira oncall filter, #health-channel, #fire-aka-merchant-care, imported GitHub issues),
is grouped into incidents, and each incident is worked by **one interactive Claude Code session in tmux**. The console
shows that session's live terminal and adds what a terminal can't: the incident view, reply cards with hash-bound
posting and read-back, one-keypress gates, files, PRs, KwikScout stage, persistence across restarts, and the data
sources. Sidebar: **Home · Issues · Sessions (Tasks · Reviews) · My PRs · Notes · Machine · Data · Maintainer** (footer:
Guide, Setup, usage meters).

Bar (29 Nov): at least as powerful as cmux + one Claude Code session per task. Anything weaker gets removed, not patched.

## Decisions that hold (and why)

- **Sessions, not pipelines (29 Nov, feedback #13 #21 #23).** Every issue and session is a real interactive Claude
  Code session with full power (shell, files, git, browser, MCPs, skills, memory). Read-only investigation phases, JSON
  contracts between phases, exact allowlists for issue runs and fail-closed kills were removed: they caused most of
  feedback #6–#19. If something gets in a session's way, give it the capability.
- **Gates stay small (29–30 Nov).** Only actions in the user's name ask, with Claude Code's own one-keypress prompt; a
  handful of never-right commands are denied. Everything else runs (details below).
- **One event = one incident = one session (29 Nov, One8 flash sale).** The One8 sale became 12 rows, 3 duplicate
  investigations and 3 near-identical replies; Slack replies were only drafts; issues showed Done with nothing posted.
  Fixes that stay: incident grouping, the answer first on the page, posting means posted (read-back), Approve all, the
  KwikScout stage chip, and a single terminal view. The replay test lives in `tests/incidents.test.ts`.
- **Terminal-only session view (29 Nov).** The rendered transcript and composer were removed; the page is status line +
  gate card + reply/PR strips + the live terminal. Typing goes straight in.
- **One-line prompts (30 Nov).** Standing instructions go into `--append-system-prompt` (rebuilt on every start and
  resume); the console only types one short line: start, re-check, new item, wrap-up.
- **Survive restarts, not freeze the Mac (30 Nov).** Sessions start with `--session-id` and resume with `--resume`.
  62 live sessions exhausted the 16 GB Mac, so at most `sessions.maxLive` (10) run; idle ones stop and resume on open.
- **Every ticket ends in a fix or a close (2 Dec).** "Waiting" needs a real blocker (`BLOCKERS` in
  `server/contract.ts`: fix in review, needs the user, tool down, awaiting an answer we asked for). Ownership by someone
  else is not a blocker.
- **Console defects get code fixes (5 Dec, #54),** with read-back checks — never "check by hand" notes in a skill.
- **Guide stays high-level (6 Dec, 3e02853):** How it works · 5 flows · issue states · Troubleshooting.
- **Local only.** Single user, loopback. Code on GitHub: main is the owner's, each user pushes their own branch, Update merges main in by intent (UPDATE.md). Watcher OFF after every start.

## Issues and incidents

- **Watcher** (`server/watcher.ts`): OFF by default and after every restart; **Refresh** runs one pass. A cheap headless
  haiku **collector** (`server/prompts.ts`) reads the sources, decides "ours", and links each item to an open incident
  or a batch label. Open Jira = the team plugin's `jira.openStatuses`; a ticket that leaves the filter is closed in the console with a wrap-up that
  reads what really happened. Per-source cursors; at most `maxNewInvestigationsPerTick` new sessions per pass.
- **Incidents** (`server/incidents.ts`): members carry `parent_id`; chatter is `joined` (no reply of its own). Fallback
  when the collector didn't link: a post in the same channel within 30 min of an incident item from that channel and
  merchant joins it; a Jira alert for a merchant with an incident item in the last 30 min joins it.
- **Titles:** source key + the ticket's own summary (Jira) or source · merchant · post (Slack). Claude's line is only the
  subtitle.
- **Investigator** (`server/investigator.ts`): queue → one session per incident, up to `sessions.maxParallel` (3) at once
  for watcher starts; manual starts always go. Folder `~/oncall-work/issues/<id>/` (outside the repo, so its CLAUDE.md
  doesn't leak in); files written there are the issue's files, attachable to the reply. Instructions: load
  checkout-oncall + kwikscout:investigate, go past L1 to a cause, look at its own output, then `propose_reply` /
  `set_status`. One KwikScout INV per incident; the stage (— / Reserved / Recorded / Graded) is read from the session's
  kwik-ops calls.
- **Activity:** others' new comments on a ticket are typed into its session (`onActivity`); a wait with no real blocker
  gets a re-check (`onStaleWait`). A new member of an open incident is typed into the incident's session, never a new
  one.
- **Cross-settling:** any session can settle other console issues one cause explains (`console_issues`, then
  `propose_reply` / `set_status` with `issue`). Those record `handled_by`; their wrap-up goes to that session once,
  after the last one closes. The issue's own running session gets a one-line stand-down note.
- **States** (`server/states.ts`): new · investigating · ready · waiting · not_ours · joined · failed · approved ·
  partial · needs_reconciliation · done. Generated into the Guide's state diagram.
- **Wrap-up** (`server/wrapup.ts`): on `done`, the wrap-up line is typed into the same session: grade the KwikScout
  record on L1 (facts, cause, verdict — wording never lowers it) and update the checkout-oncall skill, committed to the
  skill's local repo by the session.
- **GitHub issues** (`server/github.ts`, `server/links.ts`): not oncall tickets (mostly security findings). Imported from
  a pasted link, only ticked ones; read with `gh` (no Claude run) on every Refresh/watcher pass. They queue by themselves
  (`Investigator.refill`, next on each Stop): findings first (`propose_reply`, draft null, nothing posted), then the
  checkout-dev fix — approach agreed in the session, PR via `report_prs`, issue waits, done when it merges.

## Posting: approval card → executor → read-back

- `propose_reply` puts a card on the issue: exact text, target, ticked files from the issue folder, transitions by name
  (and `jira_after` assign/status moves for non-closing replies). **Approve** / **Approve all** (every ready reply in the
  incident, in order, stopping on the first failure).
- The approval stores a SHA-256 over action, target, text, files (by hash) and investigation version; the executor
  (`server/executor.ts`) recomputes it and refuses if anything changed.
- **Dry-run unless `executor.live`** (default false in code; the owner runs live). Live: each step is its own headless run
  with exactly one tool allowed and exactly the planned input — any other call, a second call or a changed input kills
  it; success is the tool's own result, never the model's summary.
- Jira: attach files first (`server/jiraAttach.ts`, one `--chrome` run; the comment never goes out if an upload
  failed), comment, transition/resolution, then an independent `getJiraIssue` read-back. Slack: `slack_reply` sends a
  real reply in the thread, read back with `slack_read_thread`. GitHub: `gh issue comment/close` (text on stdin), read
  back with `gh`.
- **Done only on a passing read-back**, never for a draft. A failed step → `partial` (finish remaining steps with the
  same approval); an executor that died mid-action → `needs_reconciliation`, never retried automatically.
- Edit posted comment (`server/commentEdit.ts`): approval → find by text → update by id → read back. Report files:
  `server/reports.ts` (HTML→PDF via headless Chrome, no network/JS).

## Sessions, terminals, gates

- **tmux layer** (`server/terminals/`): every session is a tmux session (exact `=` targets), shown over a WebSocket +
  node-pty (`bridge.ts`, loopback Host, bearer token, same-origin). Rows in the `terminals` table: Claude session id,
  owner, note, jira_key, PRs, done, `want_running`. Restored at startup (at most `maxLive`, most recent first); the
  Maintainer (`~/oncall-console`, bypass mode) is built in and pinned. Fresh start = new conversation with a handoff file;
  plain stop/resume keeps the conversation. `scripts/restart.sh` never touches tmux.
- **Tasks / Reviews:** Claude Code (or a shell) in any folder; an optional description or Jira key starts the checkout-dev
  workflow. Any session can `report_prs` (state + CI from `gh pr view`, `server/sessions/prs.ts`) and is done when they
  merge or on **Mark done**, which types the dev-skill update in.
- **Owner sessions** (`server/sessions/service.ts`): hooks (PreToolUse, Stop, Notification, UserPromptSubmit,
  SessionStart) report to the console for live status and gates; upkeep stops sessions idle past `idleStopMinutes` (60)
  and the longest-idle at the cap.
- **Gate** (`scripts/session-hook.mjs`, every rule tested in `tests/sessions.test.ts`):
  - ask: Jira/Confluence/Slack writes; `gh pr merge|close|comment|review|reopen|lock`; `gh issue` writes; `gh release`
    writes; `gh api` with a write method; force-push. Answerable in the terminal or with Allow/Deny on the page.
  - runs (30 Nov): plain branch pushes, `gh pr create|edit|ready`.
  - deny: force-push/delete of main/master/releases, any push from `~/oncall-console`, `rm -rf` of `/` or `~`,
    `gh repo delete`.
  - Console down → gated actions still ask; everything else runs.
- **Session MCP** `workstation` (`server/sessions/mcp.ts`, which lists its tools).

## Data sources

Postgres, MySQL, Redis, ClickHouse, MongoDB, Trino, Local SQLite (`server/data/drivers/`, sqlite in a worker). Env is
prod / sandbox / local. Passwords only in the macOS Keychain (`security` via execFile, never in argv, DB, logs or
prompts); optional `ssh -N -L` tunnel. Prod is read-only twice: `guard.ts` (single statement, read verbs only,
Redis/Mongo rules) and the database session. Row cap 500, 30 s timeout; sandbox/local writes need a confirm in the UI.
The per-source data chat is a headless run with the read-only policy plus `workstation-data` MCP (`describe_table`,
`run_readonly_query`): never writes, 50 rows, PII-masked (`mask.ts`). Sessions' `data_*` tools follow the source's env
(prod reads; sandbox/local write without a confirm), unmasked, 10 s timeout (30 Nov: real rows for testing).
The Data page (`#/data`, 21 Dec, #129) is full width: one lane per source (env, health, queries per slot over 24 h / 7 days
with failures on top, latest query; hover sweeps a cursor across lanes) and the latest queries below (click = open the
source with it loaded). Read-only `GET /api/data/activity` over `query_history`; each query publishes `data/query`.

## Headless runs left

Only four `claude -p` kinds remain (`server/claude.ts`, stream-json): the collector (also the review queue's board
read), executor steps, the startup tool check, and the data assistant. The collector and board read get no built-in tools
and only their reads; the check and data assistant use the read-only policy (`server/toolPolicy.ts`): `--tools` limited
to Bash/Read/Grep/Glob/Skill/ToolSearch. All get an exact `--allowedTools`, every
run's init tool inventory checked — an unknown or denied tool fails the policy (fail closed) until the check passes
again. Usage guard: the watcher and automatic session starts pause at 5-hour utilisation ≥ 70% or the console's 7-day share > 20%.

## Verified CLI facts (were SPIKE.md)

- Headless: `claude -p --output-format stream-json --verbose`; `system/init` lists `tools` and `mcp_servers`;
  `--disallowedTools` removes tools entirely; in `-p` default mode, tools needing approval are denied unless in
  `--allowedTools` (patterns like `Bash(git show:*)`); `result` has `session_id`, `total_cost_usd`, `usage`;
  `rate_limit_event` carries five-hour and seven-day utilisation (0..1) + reset times. Codex 30-day usage = newest
  `~/.codex/sessions/**/rollout-*.jsonl` line with `rate_limits`.
- Interactive (Claude Code 2.1.332, tmux, 29–30 Nov): `--session-id <uuid>` starts with a known id, `--resume <uuid>`
  restores full history. A `--settings` PreToolUse hook returning `permissionDecision: "ask"` shows the normal
  "Do you want to proceed?" prompt even under `--dangerously-skip-permissions`. A new folder asks "trust this folder?"
  (inherited by subfolders; the console answers it for folders it picked). Transcript:
  `~/.claude/projects/<cwd with / and . → ->/<uuid>.jsonl`. `--append-system-prompt` applies without showing in the
  conversation and is snapshotted per conversation, so the console passes it on every start and resume.

## Safety

- Loopback bind, other `Host` headers rejected, per-install bearer token in `data/token`, no CORS. `data/` chmod 700,
  git-ignored; raw excerpts expire after `retentionDays` (14). One instance (`data/server.pid`).
- Jira/Slack/GitHub text reaches Claude fenced as untrusted data.
- No secrets or customer PII in the repo, logs or outputs; feedback files are redacted (`server/feedback/redact.ts`).
- Tests never spawn claude, tmux, a PTY, gh or a browser, and never touch the Keychain, ssh, a real database or the real
  skill dirs (fakes enforced in `tests/setup.ts`).

## Not in the build any more

Chats / Workbench, the issue Ask chat, the old Tasks section's phases, headless investigations and wrap-ups with
their tool policies, the rendered transcript, Slack drafts as the posting path. The mockups in `design/` predate these
removals.
