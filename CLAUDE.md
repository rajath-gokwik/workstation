# Workstation (formerly the oncall console) — working on this repo

A developer's local Workstation (owner: Rajath; renamed from the oncall console 10 Dec; the folder stays ~/oncall-console): Node server (127.0.0.1:4310, Fastify, `node:sqlite`, tsx) + React UI (Vite). **Every
incident and every session is a real interactive Claude Code session in tmux** (DESIGN.md) — full power like the user's
terminal, resumable by its stored session id — and the console shows its live terminal (the only view of the
conversation) and adds incidents, reply cards, gates, files, PRs, KwikScout stage, persistence and safe posting. Sidebar: Home · Issues · Sessions (Tasks · Reviews) · My PRs · Notes · Machine · Data · Maintainer. The only headless
`claude -p` runs left: the collector, executor steps, the startup tool check, the data assistant and the review queue's board read. Bar: at least as powerful as cmux + one Claude Code session per task; anything weaker gets removed, not patched.
Git (UPDATE.md): `main` on GitHub is the owner's; everyone else commits and pushes to their own branch `u/<github-login>` (setup.sh makes it). Pushing main asks. Update from main is the Maintainer's job when the user has changes of their own: merge by intent in `.update/`, card in `data/update/card.json`, the user accepts.

Read first: `DESIGN.md` (the system as built, decisions and their dates, verified CLI facts), `README.md` (setup, run, config), `MAINTENANCE.md` (the holistic pass the server asks for every ~2 weeks). Team knowledge lives in the team plugin (`config team.dir`, checkout's: `~/workstation-teams/checkout`: `workstation.json` + `skills/checkout-oncall`, `skills/checkout-dev` and the shared writing, pages, discovery-review, release-pr-verification and greptile-review skills, symlinked into `~/.claude/skills` unless you have your own folder of that name).

## Map

- `server/sessions/` v3 core: `service.ts` (owner sessions, hook state/gates, propose_reply/set_status, upkeep) ·
  `transcript.ts` (reads ~/.claude/projects/<cwd>/<id>.jsonl into tool rows; adopts transcripts for --resume) ·
  `mcp.ts` (stdio MCP `workstation` per owner) · `prompts.ts` (standing instructions → `--append-system-prompt`, rebuilt on every start/resume; the console only types one-line messages: start, re-check, new item, wrap-up) · `routes.ts`
  · `scripts/session-hook.mjs` (PreToolUse gate: ask for actions in the user's name, deny a few; reports events) ·
  `web/src/sessions/SessionView.tsx` (live terminal + status + Allow/Deny + PRs; no transcript renderer)
- `server/sessions/diff.ts` + `web/src/sessions/DiffDialog.tsx` Diff button: unpushed + uncommitted changes in the session's folder and every repo it edited, vs the nearest base branch (diff2html)
- Test button (`Sessions.startTest`, `testPrompt`): writes a one-use grant `data/sessions/grants/<terminal>-deploy` (expiry + the team's deploy command) that the hook spends on one bare `<command> <colour>` PR comment, types the team recipe line; the session's `report_test` fills the strip (`terminals.test_json`); Attach to ticket types `attachPrompt` (the click is the approval)
- Code review (`server/sessions/review.ts`, `web/src/sessions/ReviewCard.tsx`): Reviews (`#/reviews`) → Review starts one session per PR (`startReview`, in the repo's local checkout); the session calls `propose_review`; the user ticks/edits findings and the verdict; Post sends exactly that as one `gh api …/reviews` POST (stdin) and reads state, body and comment count back; new commits after a posted review type one re-review line per head; the session stays open until the user closes it (no auto-close on merge, 21 Dec). Review sessions (`review_json` set) list under Reviews (`#/reviews`), the rest under Tasks; with the watcher on, `pickupReviews` starts sessions for new PRs in the review queue (≤2 a pass; the first pass only records the backlog in data/sessions/review-seen.json)
- `server/prsPage.ts` + `web/src/PrsPage.tsx` My PRs (`#/prs`) and the review queue (`#/reviews` with no review open; `/api/prs`): My PRs = your open PRs (gh, active 30 days); Reviews = open-sprint Code Review tickets assigned to you (one headless run with only `searchJiraIssuesUsingJql`, `readBoard`, every 30 min + Refresh; the server reads the tool result) + `+ Add` (PR link / ticket key); a ticket's PRs = key in PR title/body, PR links in its description/comments, or Link PR; open review sessions whose PR is on no ticket; never GitHub review requests; dev = PR author. Snapshot in meta `prs:snapshot`, adds in `prs:manual`. Review sessions show the review beside the terminal (`ReviewCard.tsx`)
- Usage panel (#133, `server/usageDetails.ts` → `/api/usage/details`, `web/src/shell/Usage.tsx`): click the sidebar 5h/7d rows → plan (from ~/.claude.json, no personal fields), both windows, tokens and cost "if billed by API" from ~/.claude/projects transcripts (streamed, cached per file, deduped by message id; prices in one dated table), by model / Workstation session, 30 daily bars. The header pill only shows non-green memory pressure
- Context meter (`Terminals.contextOf` → `TerminalView.context`, `ContextMeter` in SessionsNav): last turn's input tokens of the 1M window; amber from 400k (fresh start at a break), red at `sessions.autoFreshTokens` (700k: auto fresh start once idle 10 min); in the session bar, and on list rows from 400k
- Add Jira ticket (`server/jiraImport.ts`, `web/src/JiraImportDialog.tsx`; Issues, Refresh ▾, ⌘K): one ticket → issue (summary from one `readBoard('key = …')` run) → its session starts; a known ticket just opens. Off oncall the user adds tickets this way, not with Refresh
- Reopen an old conversation (the user asks "reopen the X session" often): find its transcript in ~/.claude/projects (rank by mentions), `POST /api/sessions` {name,cwd,command:'shell'}, stop it, set `command='claude-bypass'`, `claude_session_id` (and `jira_key`) on the row, `POST /api/sessions/<id>/resume` (264, 272, 274 on 17–18 Dec)
- Quick check (`Sessions.quick`, Home box, ⌘K and Tasks `+ Quick` open it as a dialog): paste a link/key/question → throwaway session in `<workRoot>/quick/<time>`, names itself (`set_title`), no issue/KwikScout/wrap-up, `terminals.quick_at`; never deleted by itself (21 Dec)
- Task journey at the top of a session (`server/sessions/journey.ts`, 21 Dec): `report_prs` role (feature · release · others'; others' never move the route strip), `report_stage` (station tested + screenshots, `needs_you` → amber Your step bar; known blockers per station in the team plugin's `route[].blockers`), Sent trail (PostToolUse hook on gated writes → `terminals.sent_json`), + Link ticket; a quick check that opens PRs drops `quick_at` and renames itself. Layout (21 Dec): one status row (state · context · route as an inline dot stepper · `N PRs ▾` / `Page ↗` / `Sent N ▾` chips that open panels); only Your step adds a row; Terminal.app lives in the ⋯ menu; Diff shows only once its check finds changes
- Tasks page (`web/src/sessions/TasksBoard.tsx`, full width): Pinned (☆ → `terminals.starred_at`, also listed in the sidebar under Tasks) · Active (last 2 days, needs you first) · Shelf; no closed state for tasks or reviews: Finish / × = `Sessions.finish` (done = 1 hides it, wrap-up typed, removed when that turn stops or upkeep finds it stopped; no wrap-up → removed now, 21 Dec); session pages have no list on the left (← Tasks / ← Reviews)
- `server/sessions/prs.ts` PR state/CI via `gh pr view`; a check also failing on the base branch (its newest commit that ran CI, cached 10 min) counts as `base`, not `fail` (org-wide semgrep/tests/trivy/lint are broken) · `web/src/sessions/` Sessions list, New session dialog, session page
- `server/claude.ts` spawn + parse stream-json (headless runs) · `server/toolPolicy.ts` read-only allowlist (collector)
- `server/prompts.ts` collector + executor step prompts
- `server/watcher.ts` ticks, dedupe, cursors, "Closed in Jira" (open = the team plugin's `jira.openStatuses`; anything else closes), others' new comments → the issue's session (`onActivity`), waits with no real blocker → re-check (`onStaleWait`) · `server/incidents.ts` groups items into incidents (collector
  decision + same-channel burst fallback; members have parent_id, chatter is `joined`) · `server/investigator.ts` queue → incident sessions (parallel cap)
- `server/executor.ts` approvals (hash-bound; **dry-run unless `executor.live`**) · `server/recovery.ts` startup recovery
- `server/jiraAttach.ts` attach the issue's report files to the ticket before the comment: one `--chrome` run, fixed
  calls (tab/ref from earlier results), files bound by SHA-256 in the approval hash, read-back checks the ticket
- `server/commentEdit.ts` Edit posted comment (approval → find by text → update by id → read back) · `server/reports.ts`
  issue report files (`data/reports/<id>/`, HTML→PDF via headless Chrome, no network/JS)
- `server/github.ts` + `server/links.ts` GitHub issues: imported links (`links` table) read with `gh` (no Claude run),
  synced on every Refresh/watcher pass; replies post with `gh issue comment/close` (text on stdin) and read back ·
  `web/src/ImportDialog.tsx`, `web/src/RefreshButton.tsx` (Refresh ▾ menu: sources, links, Import)
- `server/wrapup.ts` on `done`, types the wrap-up (grade + skill update) into the issue's session
  · `server/engine.ts` wiring (store transition hook → wrap-up)
- `server/states.ts` allowed state transitions · `server/store.ts` SQLite · `web/src/` UI
- `web/src/shell/` app shell: `Sidebar.tsx` (the sections above; footer Guide/Setup, `Usage.tsx` rows + popover)
  · `ListColumn.tsx` · `web/src/render/` markdown + ⏺ tool rows
- `server/terminals/` tmux layer for every session (`tmux.ts` argv builders, exact `=` targets, paste/keys; `service.ts`
  rows (terminals table: session id, owner, note, jira_key, prs_json, done), resume/restore, Maintainer; `bridge.ts` WebSocket + node-pty)
- `server/feedback/` reports → `data/feedback/<id>.md` (redacted), auto-reports (24h dedupe), Fix with Maintainer ·
  `web/src/feedback/` queue, item page, floating Report a problem · `scripts/feedback.sh fixed <id> <sha>`
- `server/data/` data sources: `guard.ts` (prod read-only, single statement, Redis/Mongo rules) · `drivers/*` (session-level
  read-only + row cap per DB; sqlite in a worker) · `keychain.ts` (`security` via execFile, secrets never stored) ·
  `tunnel.ts` (ssh -N -L) · `assistant.ts` (per-source sessions) · `mcp.ts` (stdio MCP `workstation-data`: describe_table / run_readonly_query, masked by `mask.ts`) ·
  `service.ts` + `routes.ts` (`/api/data/*`) · `web/src/data/` landing (`DataHome.tsx`: lanes per source + latest queries, `/api/data/activity`), source form, source page, result grid
- M2 (10 Dec): `server/home.ts` + `web/src/home/` Home rows (pure `homeRows`, gathered in app.ts `/api/home`) · `server/machine.ts` + `web/src/machine/` (30 s sysctl/ps/lsof samples in `machine_samples`, freezes = gaps without a wake; above green `Sessions.relieve` stops the longest-idle session and kills leftovers, `Sessions.pressure` holds the auto queue) · `server/notes.ts` + `web/src/notes/` (`notes.dir`, notes_* MCP tools) · `server/pm.ts` + `web/src/maintainer/` (PM pass, shown to the user as the Maintainer's walkthrough since 21 Dec: session "Walkthrough <date>" marked by `data/sessions/pm/<terminal>`, kept off Tasks/Notes by slug, not an Atlas crew member; its hook denies every ask; proposals in `pm_proposals`; page views in `page_views`) · `Sessions.autoFreshStart` (`sessions.autoFreshTokens`)
- M3 (10 Dec): `server/team.ts` (team plugin `workstation.json` + identity `config.me`; `team()`, `me()`, `applyTeam`; tests use `tests/fixtures/team.ts`) · `server/setup.ts` + `web/src/setup/SetupPage.tsx` (checks, dry-run apply; `setSetupExec`/`setSkillsHome` fakes) · `scripts/setup.sh` (install from a folder copy) · `web/src/team.ts` (team labels from /api/state). tmux sessions are `ws-<slug>`. Keychain service stays `oncall-console`.
- Atlas (`#/knowledge`, `#/atlas`, 22 Dec revamp): two kinds of knowledge. **Skills** = how to work, a fixed set (Personal `~/.claude/CLAUDE.md`, writing, pages, checkout-oncall, checkout-dev; "a skill for X" = a section of one first). **Facts** = what is true, rows in `brain_facts` (`server/brain.ts`), each with a source and one `topic` (an `data/atlas-topics.json` id or `general`; retired/replaced rows stay for Undo). `server/atlas.ts`: topics (facts, sessions = Scribe tags on `atlas_transcripts.topics`, else ≥2 typed messages or the Workstation name match, briefing), General facts, skills grouped by owner (realpath-deduped), data/tools/keys as `ref`; decisions (`atlas_decisions`: files · proposal · topic · fact, all with Undo; `autopilot()` applies the night's `skill_proposals` with no `verify` line; only a session's CLAUDE.md/skill change or a `verify` one waits) · `server/sleep.ts` the **Scribe** (nightly: facts add/replace/retire, topics add/remap, session tags, skill-line proposals; auto-memories changed that day are read too) · Briefer (`atlas.briefingFor`: General facts + each named topic's facts, skill section, last 3 sessions) · `server/atlasRoutes.ts` wiring, crew (Scribe, Briefer, Maintainer), `POST /api/atlas/chat` (one "Atlas chat" session), `/api/atlas/sessions/open` (open or resume a past session), `atlas_*` tools and `secret_run` (hook asks each use; $WS_SECRET, output masked) · `web/src/atlas/`
- `server/maintenance.ts` when a holistic pass is due (days + commits in the repo and the team plugin since `scripts/maintenance.sh done`; Run maintenance = the user's only button: feedback, cleanup, then `done` starts the walkthrough); types one line into the idle Maintainer; checklist in `MAINTENANCE.md`
- `server/updates.ts` + `scripts/update.sh` + `web/src/shell/Update.tsx`: hourly check of the app's and the team plugin's clones against origin/main (behind / own); Update fast-forwards when nothing of yours is in the way, else types UPDATE.md into the Maintainer; its card (Accept / Discard) sits on the Maintainer page; the owner (on main) sees teammates' `u/*` branches there with Review
- Installable app (`web/public/manifest.webmanifest`, `sw.js`, `web/src/shell/appMode.ts`): Chrome › Install gives its own window; Dock badge = Home's count; a Mac notification for a new Home row while in the background
- `server/corrections.ts` + `scripts/corrections.ts` the user's own corrections across all transcripts, for the maintenance pass's personal-layer check
- `server/messages.ts` every user-visible banner/error (Troubleshooting is keyed by these ids; a test scans the code)
- Guide (kept short on purpose, 6 Dec: How it works · 5 Flows · Issue states · Troubleshooting): content in `guide/`
  (`overview.md`, `troubleshooting.md` items `## Title {#id}` with `keys:` lines; `flows/*.json` + `order.json`;
  `lanes.json`, `states.json`, `map.json`) · `server/guide/` loader, generators (states, version),
  live status registry (`registerGuideStatus`), `/api/guide/*` · `web/src/guide/` page, SequenceDiagram, StateDiagram,
  SystemMap, search, `explain.ts` (Explain this page) · `web/src/palette/` ⌘K (`registerPaletteSource`)
- Data in `data/` (db, token, config, ca.pem, sessions/ hook settings + MCP configs) — git-ignored, chmod 700. Issue
  workspaces (session folders, attachable files): `~/oncall-work/issues/<id>/`. Log: `/tmp/workstation.log`.

## Fixing something

1. Reproduce: read the log, the issue's row and its runs (`sqlite3 -readonly data/console.db`), the page in Chrome.
2. Write/adjust a vitest test first (tests mock claude — they must never spawn the real CLI).
3. Fix, `npm test`, `npm run build`, commit (conventional message + `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`).
4. Restart: `scripts/restart.sh` (kills the server, starts it under caffeinate with the CA bundle, waits for policy ok).
   It refuses while any headless Claude run is in progress (exit 3) — wait and retry; `FORCE=1` only when the user says so.
   Sessions live in tmux and are not affected by a restart.
5. Re-check in the UI (a hard reload: hash-only navigation keeps the old bundle).

## Building Workstation milestones

The spec is `design/workstation/index.html` (app map wireframes with shows / actions / empty / done-when, flows, decisions).
Start a milestone by reading its sections there, not a summary of them (a compacted conversation keeps only the
milestone's name). Before calling it done, have a fresh agent with no context compare the running app against every
item of those sections, and report a built / not-built table (M1, 10 Dec: the Tasks/Reviews split and review pickup
were missed because "done" was judged from a one-line list).

## Rules that must survive every change

- Sessions have terminal power. No read-only phases, JSON-contract pipelines or fail-closed kills for issues and sessions —
  The owner (Rajath) explicitly dropped them (feedback #13/#21/#23). If something gets in a session's way, give it the capability.
- Anything that acts in the user's name is gated, lightly: the PreToolUse hook asks (one keypress, answerable on the page) for
  Jira/Confluence/Slack writes and gh writes (branch uploads and gh pr create/edit/ready run, 30 Nov; issue links, worklogs and reactions run, and for 10 min after an approved write its uploads to that conversation and transitions/edits of that ticket/page run, 21 Dec #131); a Test click spends a one-use grant on exactly one `/deploy <colour>` comment; it denies only force-push/delete of main/master/releases, any push
  from ~/oncall-console, rm -rf of / or ~, gh repo delete. Keep the list small; every rule is tested in sessions.test.ts.
- Issue replies normally post through the approval card (propose_reply → Approve / Approve all → executor: hash-bound text +
  ticked files from the incident folder + transitions by name, read back from Jira; Slack = a real reply in the thread, read
  back with slack_read_thread). Done only on a passing read-back — never for a draft. The comment never goes out if an upload failed.
- GitHub issues (source `github`, mostly security findings) are NOT oncall tickets: imported from a link the user pastes,
  they queue by themselves (`Investigator.refill` ← `store.queuedIssues()`, every source, up to sessions.maxParallel, next on each
  Stop) — findings first (propose_reply, draft null, nothing posted to GitHub), then the checkout-dev fix: approach agreed
  in the session, PR via report_prs → issue waiting → done when it merges. Only ticked issues come in; unticked ones are
  never added by a later sync. (A github draft can still post a gh comment through the card if the user asks.) Tests use
  `setGhExec` fakes (setup.ts refuses the real gh).
- One event = one incident = one session. Never let a Slack message or alert for an open incident start its own session;
  members get their own reply card from the incident's session (propose_reply/set_status with `issue`). Any session can
  settle other console issues one cause explains (`console_issues`, then propose_reply/set_status with `issue`; a plain
  session must give `issue`); the issue's own running session gets a one-line stand-down note. Cards still need Approve.
  Such issues record `handled_by` (that session's terminal): their wrap-up goes there, once, after the last one closes.
- Titles: source key + the ticket's own summary (Jira) or merchant · post (Slack); Claude's title is only the subtitle.
- Watcher OFF by default and after every restart. Executor dry-run in code unless `executor.live` (the owner runs live —
  don't flip it back).
- Sessions must survive restarts and reboots: start with `--session-id`, resume with `--resume`, `want_running` rows are
  restored at startup — at most `sessions.maxLive` (10), most recent first. Upkeep stops any idle session after
  `idleStopMinutes` and the longest-idle at the cap (62 live sessions froze the 16 GB Mac, 30 Nov); stopped ones resume
  when opened. Never kill the user's tmux sessions in a restart; `scripts/restart.sh` leaves tmux alone.
- Guide: a new banner/error string goes into `server/messages.ts` with a Troubleshooting entry (tests enforce both);
  a new flow step's files must exist. Keep the Guide high-level: no new sections or runbooks without the owner (Rajath) asking.
- Data sources: prod stays read-only (guard + session level). The data chat's Claude never writes and gets masked rows.
  Sessions' data tools (`data_*` in `server/sessions/mcp.ts` → `/api/data/session/*`) follow the source's env — prod reads,
  sandbox/local writes without a confirm — unmasked, 10 s timeout (the owner asked for real rows for testing, 30 Nov). Source
  passwords live only in the Keychain. Tests never touch the real Keychain, ssh or a real database (Local SQLite is real).
- No secrets or customer PII in the repo, logs or prompts' outputs.
- Tests never spawn claude, tmux or a PTY, nor open the browser (`setSpawner` / `setTmuxExec` / `setPtySpawner` / `setBrowserOpener` fakes; setup.ts refuses real
  ones) and never touch the real home skill dirs or ~/.claude/projects (`setProjectsRoot`). Text typed into a session goes
  through a tmux buffer or `send-keys -l --` as one argv element, never a shell string.
- Never post to Jira/Slack while testing, and never answer a session's gate while testing. Real smoke tests: haiku, sparingly.
- Writing in drafts/findings follows the writing skill (`~/.claude/skills/writing`).
- Lessons go to their layer: the user's preferences about how things are shown or done → `~/.claude/CLAUDE.md` (every session
  reads it); oncall/dev rules → their skill; repo facts → the repo. Every wrap-up says so (`PERSONAL_LAYER` / `personalRule()`, tested).
