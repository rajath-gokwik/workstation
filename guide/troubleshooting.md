---
section: troubleshooting
title: Troubleshooting
---
Symptom → cause → fix. Every banner and error Workstation can show is listed under one of these entries (a test enforces it), so searching the exact text you see finds the fix.

## Can't reach Workstation server {#server-unreachable}
keys: banner.serverUnreachable, server.unauthorized, server.badHost

**Symptom:** a red banner on every page, or API calls answering *unauthorized* / *bad host*.

**Cause:** the server is down or restarting; the page was opened under a host other than `127.0.0.1:4310` / `localhost:4310`; or the page's token is stale (the token file changed).

**Fix:** run `scripts/restart.sh`, then reload the page. Open Workstation at `http://127.0.0.1:4310`. The banner clears by itself once the server answers again.

## Another console is already running {#already-running}
keys: server.locked

**Cause:** `data/server.pid` belongs to a live process. **Fix:** `pkill -f server/index.ts`, or use `scripts/restart.sh`, which does it for you.

## Tool check failed / not passed {#tool-check}
keys: banner.policyFailed, banner.policyUnknown, banner.policyChecking, policy.failed, policy.checking, policy.notPassed, policy.checkRunning, policy.newlyDenied, run.outsideAllowlist, run.toolCheckNoInventory, run.noInitInTime, run.noInventory, run.badInit, run.toolBeforeInit

**Symptom:** the collector (Refresh, the watcher) and the executor are refused; the banner names the reason. Sessions are not affected.

**Cause:** a read-only run's tool inventory contained a tool that isn't on the exact allowlist (usually a new connector tool after a Claude Code or connector update), arrived late, or never arrived. The policy fails closed for every headless run.

**Fix:** read the violations in the banner. If it's a harmless new *read* tool, add it to the allowlist in `server/toolPolicy.ts` (with a test); if it's a write tool, add it to `DENIED_TOOLS`. Then **Re-run tool check**. If the check timed out, Claude may be slow to start — check `claude` works in a terminal, or raise `policy.initTimeoutSec`.

## Watcher paused at the usage guard {#watcher-paused-usage}
keys: banner.watcherPaused, guard.fiveHour, guard.consoleShare

**Cause:** Claude's 5-hour window is at or above `guards.fiveHourPauseAt`, or Workstation has used more than `guards.consoleSevenDayShareMax` of the 7-day window. Automatic investigations and wrap-ups wait; manual starts still work.

**Fix:** wait for the reset time shown under **Usage** at the bottom of the sidebar, then turn the watcher back on. Adjust the thresholds in `data/config.json` if they're wrong for you.

## Collector failed {#collector-failed}
keys: watcher.collectorFailed, run.spawnFailed, run.startFailed, run.noResult

**Cause:** the `claude` process couldn't start or ended without a result — signed out, wrong `claudeBin`, or a CLI crash.

**Fix:** run `claude -p "ok"` in a terminal. Sign in if asked. Check `claudeBin` in `data/config.json`. Then turn the watcher back on.

## Editing a posted comment {#edit-comment}
keys: edit.noPosted, edit.changed, edit.same, edit.busy, edit.notFound, edit.done, edit.failed, edit.unverified, edit.dryRun, edit.interrupted

**Cause:** **Edit posted comment** (on an issue whose reply Workstation posted live) updates that same Jira comment — no new comment, no transitions. You approve the exact new text; the executor finds the comment on the ticket by its posted text, updates it by id (tags become real mentions), and reads it back. It refuses when another action is running, the text didn't change, or the comment you loaded isn't the latest posted one. If someone edited or deleted the comment in Jira, it can't be found by its text and nothing is changed.

**Fix:** reload the issue and try again. If the comment was changed in Jira, edit it there. After *interrupted*, open the ticket and check the comment by hand — edits are never retried automatically.

## Report files on an issue {#report-files}
keys: files.notFound, files.pdfNotWritten

**Cause:** an issue's session writes its files into its folder, `~/oncall-work/issues/<issue id>/`. Tables are CSV; a report is an HTML page Workstation turns into a PDF with headless Chrome (page locked by CSP: no scripts, no network). The files appear under **Files** on the issue. *Isn't there any more* means the file was removed or renamed on disk.

**Fix:** reload the issue. Use **Show in Finder** to drag files into Jira, or tick them on the approval card so Workstation attaches them. If a PDF is missing, check `/tmp/workstation.log` for "report PDF … failed".

## A connector signed out {#connector-signed-out}
keys: watcher.connectorDown, watcher.sourceFetchFailed

**Cause:** the claude.ai Slack or Atlassian connector isn't connected in headless runs (`needs-auth`, `failed`), or one source returned an error. That source's cursor is kept, so nothing is lost.

**Fix:** run `/mcp` in Claude Code and re-auth the connector, then turn the watcher back on.

## Collector output unreadable {#collector-unreadable}
keys: watcher.collectorUnreadable, watcher.collectorNoJson

**Cause:** the haiku collector didn't return the `{items:[…]}` JSON. Usually transient.

**Fix:** press Refresh. If it repeats, look at the collector run in the log; a connector problem is the usual root cause.

## A check is already running {#check-running}
keys: watcher.checkRunning
A watcher pass is in progress (the button says *Checking…*, or *Checking Jira…* for a Refresh of some sources). Wait for it to finish.

## A done ticket came back {#reopened}
keys: issue.reopened
Someone moved the ticket to Re-Open / Reopened in Jira after Workstation closed it. The issue goes back to Investigating and its session gets that line: it reads the new comments and proposes a new reply card. A ticket that stays in Re-Open triggers this once.

## A GitHub issue waits on its fix PR {#github-pr}
keys: issue.prOpen, issue.prMerged, issue.staleWait, issue.gradeRetry
An imported GitHub issue's session opened a fix PR (after you agreed its approach in the session). The issue waits while the PR is reviewed on GitHub and closes by itself when it merges; its PR shows on the issue page with CI.

## Redis: "Connection is closed" with TLS on {#redis-tls}
keys: data.redisTlsOff

**Cause:** TLS defaults to on for prod and sandbox sources, but many ElastiCache clusters run without in-transit encryption. The server drops the TLS handshake and the Redis client only says *Connection is closed*.

**Fix:** edit the source → Advanced → TLS: **Off**, then Test. (`printf 'PING\r\n' | nc HOST 6379` answering `+PONG` confirms a plain-text server.)

## Couldn't add a Jira ticket {#jira-ticket}
keys: jira.badKey, jira.notFound, jira.readFailed

**Cause:** the key isn't a ticket key (PROJECT-123), Jira doesn't show it to you, or the Atlassian connector is signed out.

**Fix:** paste the key or the ticket's link; if it says it couldn't read Jira, run `/mcp` in Claude Code and sign in to Atlassian, then try again.

## Couldn't read a GitHub link {#github-link}
keys: links.noUrl, links.noNumbers, links.readFailed, links.notFound, github.notALink, github.notGithub, github.notIssues, github.subPage, github.notJson, github.badTarget

**Cause:** the link isn't a github.com issues link (a search, `OWNER/REPO/issues`, or one issue — not a PR or a sub-page), or `gh` couldn't read it: not signed in, no access to the repo, or GitHub refused.

**Fix:** run `gh auth status` in a terminal (sign in with `gh auth login` if needed) and check you can open the link in the browser. A link that fails on Refresh shows *failed* in the Refresh menu; its issues stay as they are.

## Pick at least one source {#refresh-sources}
keys: watcher.badSources
The Refresh menu (▾ next to Refresh) was sent with no source ticked. Tick Jira, #health-channel or #fire, or press **Refresh** itself to check all three.

## Investigation failed {#investigation-failed}
keys: display.investigationFailed, investigation.noJson, investigation.invalidFields, run.timedOut, run.slept, run.ended

**Cause:** the session's `propose_reply` call had invalid fields (Claude sees the error and fixes it), or a headless run (collector, executor step) timed out or ended early.

**Fix:** open the issue's session and read the last tool rows; tell Claude what to fix. For headless runs, read `/tmp/workstation.log`.

## The page changed under you {#stale-page}
keys: issue.invChanged, issue.invChangedShort, issue.actionChanged, issue.notReady, issue.wrongState, approval.refused, issue.nothingToExecute, issue.emptyReply, issue.emptyText

**Cause:** the investigation was re-run, the draft or target changed, the issue moved state (another tab, a double click), or there is nothing executable. Approvals are hash-bound to exactly what you saw, so Workstation refuses rather than post something else.

**Fix:** reload, read the draft again and approve again. *Nothing to execute* means copy the text and post it yourself.

## Claude is busy on this issue {#busy}
keys: issue.stillInvestigating, issue.cantReinvestigate, chat.stillAnswering
You can always type into a session — Claude reads it after the current step. Marking an issue *not ours* waits for its current step; an approval in flight blocks re-checks until it finishes.

## Executor failed or partly done {#executor-failed}
keys: executor.failed, executor.partial, executor.moreThanOne, executor.unexpectedTool, executor.inputDiffers, executor.noCall, executor.noResult, executor.toolError, executor.unreadableReadBack, executor.emptySlackReadBack, executor.readTransitions, executor.noRoute, executor.tagNotFound, finish.notPartial, finish.noApproval, finish.noComment, finish.noPost, finish.changed, finish.running

**Cause (live mode only):** a step's run didn't make exactly the planned call, the tool returned an error (often a wrong parameter name or a missing transition), or the read-back didn't find the comment / final status (Jira) or the posted message in the thread (Slack). A Slack reply that posted but didn't read back stays "Posted, not verified": **Retry check** reads the thread again and never posts twice.

Tags and links: each `[~Name]` must resolve to a Jira user (people on the ticket — reporter, assignee, commenters and anyone they tagged — then Jira's user search), or nothing is posted (*couldn't find … in Jira*): fix the tag on the card and approve again. URLs go out as real links. The read-back fails (Partly done) if a tag came back as plain text or a URL isn't a link.

Closing moves the ticket by transition name from wherever it is (Jira's offered transitions are read first); "no way to … from here" lists what Jira offered.

**Fix:** read the ✓/✗ step log in the conversation. Finish the remaining steps by hand in Jira, or fix the step in `server/executor.ts` with a test. Nothing is retried automatically. When the comment posted but a later step (moving or the resolution) failed, **Finish remaining steps** on the issue re-runs only the steps that didn't succeed, for the same approval, then reads the ticket back again.

## Attaching files failed {#attach-failed}
keys: attach.slackOnly, attach.tooBig, attach.notFound, attach.countMismatch, attach.fileDiffers, attach.extraCall, attach.callBeforeResult, attach.inputDiffers, attach.jiraRefused, attach.noTab

**Cause:** files ticked under Files are uploaded to the ticket through Claude in Chrome before the comment, in one run whose every call is fixed in advance. Chrome wasn't connected to Claude Code, you weren't logged into Jira in Chrome (401/403), a file changed or vanished after you approved, or the run made a call that wasn't in the plan. Attach works for Jira replies only, 10 MB in total.

**Fix:** nothing was posted — the comment only goes out after the upload succeeds. Run `/chrome` in Claude Code (or reload the Claude extension) and check you're logged into Jira in Chrome, then approve again. Or untick the files, attach them by hand and approve.

## Check by hand {#check-by-hand}
keys: display.interrupted, issue.reconcileTarget

**Cause:** the server stopped while an approved action was executing. **Fix:** look at the ticket or thread, then *It went through — mark done* or *It didn't — back to ready*.

## Wrap-up failed {#wrapup-failed}
keys: wrapup.failed, wrapup.noSession, issue.wrapupOnlyDone

**Cause:** the issue has no session to wrap up (closed before one started), or the session couldn't be reached. The wrap-up itself (grade + skill update + commit) runs inside the session — read it there.

**Fix:** **Retry** on the done issue's wrap-up line (it starts or resumes the session).

## Not found {#not-found}
keys: issue.notFound, issue.notFoundShort, issue.badId
A stale or malformed link. Go back to the Issues list or the sidebar.

## Stopped {#run-stopped}
keys: run.stopped
A headless run was stopped by you or by a restart. Sessions are never stopped by a restart.

## Approved, but nothing was posted {#confirm-result}
keys: wb.dryRun
Approvals are **dry runs** until `executor.live` is true — the issue shows the exact calls it would have made. Post the text yourself, or set `"executor": { "live": true }` in `data/config.json` and run `scripts/restart.sh`.

## Guide can't show a file {#guide-source}
keys: guide.sourceRefused
The Guide shows only source and docs (server, web/src, guide, scripts, tests, design, top-level docs) — never `data/`, tokens or dependencies.

## npm or fetch fails with TLS errors {#tls}

**Symptom:** `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, *Exit handler never called*, or fetch.js failing on public pages.

**Cause:** Netskope intercepts TLS with a corporate root that Node doesn't trust.

**Fix:** build the keychain bundle (`security find-certificate -a -p` of the System, SystemRoots and login keychains into one PEM) and set `NODE_EXTRA_CA_CERTS` to it — for `npm install`, and for the server (`scripts/restart.sh` uses `data/ca.pem`).

## Prod refused a query {#data-prod-read-only}
keys: data.prodReadOnly, data.keysBlocked, data.claudeReadsOnly, data.claudeReadsShort

**Cause:** working as designed. Prod sources only run reads; the guard checks the statement before sending it and the database session is read-only as well. The data chat's query tool never writes, on any environment; session `data_query` writes only on sandbox/local. Redis `KEYS` is blocked on prod because it scans the whole keyspace.

**Fix:** rewrite it as a read (use `SCAN 0 MATCH <pattern> COUNT 1000` for Redis). For writes, use a sandbox or local source — they need your confirm per query.

## Sandbox asks to confirm a query {#data-confirm}
keys: data.confirmWrite
Sandbox and local sources allow writes, but only after you confirm that exact query (the confirm is bound to its text). Read the statement in the dialog, then confirm or cancel.

## The query was rejected before it ran {#data-query-shape}
keys: data.emptyQuery, data.tooLong, data.oneStatement, data.unterminatedComment, data.unterminatedDollar, data.unterminatedQuote, data.unterminatedQuoteIn, data.redisMax, data.mongoJson, data.mongoOneObject, data.mongoCollection, data.mongoOp, data.mongoPipeline, data.mongoLimit, data.badTableName, data.giveTable

**Cause:** the guard parses every query first: one statement at a time on every environment, quotes and comments must close, Redis runs at most 20 commands, MongoDB queries are one JSON object with a collection and a read op.

**Fix:** run statements separately, close the quote or comment, or follow the example the message shows.

## Query timed out {#data-timeout}
keys: data.timedOut, data.timedOutShort, data.sshNotReady

**Cause:** the query took longer than `data.timeoutSec` (30 s by default), or the SSH tunnel didn't come up.

**Fix:** narrow the query (filters, indexes, a smaller time range) or raise the timeout for non-prod work. For tunnels, connect once from a terminal (`ssh user@bastion`) to accept the host key — Workstation never prompts.

## Password missing from the Keychain {#data-keychain}
keys: data.keychainMissing, data.keychainSave, data.keychainReadBack, data.keychainAccount

**Cause:** the Keychain item for the source was deleted, or macOS refused to save it.

**Fix:** open the source, press **Edit**, type the password again and save. If saving fails, unlock the login keychain in Keychain Access and try again.

## Add-source form errors {#data-form}
keys: data.formName, data.formType, data.formEnv, data.formPort, data.formSshPort, data.formSqlitePath, data.formSqliteSsh, data.formHost, data.formHostPlain, data.formUser, data.formSshHost, data.formSshUser, data.formSshNeeded, data.formSrvSsh, data.noFile, data.trinoTls
The form refuses values that could inject options or can't work: hosts must be plain names (no `https://`, paths or spaces), ports 1–65535, SQLite needs an existing file and no tunnel, MongoDB SRV can't tunnel, Trino sends a password only over TLS. Fix the field the message names.

## Certificate errors on a data source {#data-tls}
keys: data.prodMustVerify, data.rdsCaMissing, data.caPathText, data.caPathAbsolute, data.caPathTooBig, data.caPathMissing, data.caPathNotPem, data.trinoTooLarge

**Symptom:** Test connection or Run fails with "self-signed certificate", "unable to get local issuer certificate" or "Hostname/IP does not match", or the form refuses the TLS options.
**Cause:** database certificates are always verified: against Node's roots, Workstation's CA bundle (`data/ca.pem`, the Netskope keychain export), `NODE_EXTRA_CA_CERTS` and the source's own CA file.
**Amazon RDS / Aurora / DocumentDB** (`*.rds.amazonaws.com`, `*.docdb.amazonaws.com`): their certificates chain to
Amazon's RDS roots, which Node doesn't ship, so you see "self-signed certificate in certificate chain". Workstation adds
AWS's RDS bundle (`data/certs/rds-global-bundle.pem`, from `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`)
for those hosts automatically and still verifies, prod included. If the error says the bundle is missing, download
that file to that path and test again.
**Fix:** point **CA certificate (PEM file)** at the server's CA. For a sandbox/local server with a self-signed certificate, tick **Trust self-signed certificate**. Prod sources always verify and can't use that option. If you go through an SSH tunnel the certificate is still checked against the real host name, so use the CA file rather than turning checks off.

## Schema won't load or Trino returns an HTTP error {#data-schema}
keys: data.schemaTooSlow, data.trinoHttp

**Cause:** the database didn't answer the table listing in time, or Trino's HTTP API refused the request (401 means the user or password is wrong).

**Fix:** press **Test connection** on the source; for Trino check the user, password, catalog and TLS setting, then reload the schema.

## Data page lost its place {#data-stale}
keys: data.noSource, data.noConversation, data.noRun, data.resultGone, data.emptyMessage, data.messageTooLong
The source, conversation or result was deleted or the server restarted (results live in memory). Reopen the source from **Data** and run the query again.

## Session won't start or restart {#terminal-create}
keys: terminal.folderRequired, terminal.folderAbsolute, terminal.folderNotFound, terminal.notAFolder, terminal.folderOutsideHome, terminal.folderGone, terminal.badCommand, terminal.unknownCommand, terminal.nameRequired, terminal.nameTooLong, terminal.nameChars, terminal.nameTaken, terminal.badSlug, session.quickEmpty
The folder must exist inside your home folder; the name needs a letter or digit (60 characters max); the command is one of the three offered. If a session's folder was deleted, recreate the folder or start a new session.

## Session actions refused {#terminal-actions}
keys: terminal.notFound, terminal.devBuiltIn, terminal.stopFirst, terminal.issueOwned, terminal.notRunning, terminal.tmuxPath, terminal.openFailed, terminal.tmuxList, terminal.tmuxKill
Delete (Sessions page: the × on a row, Clear done, or Delete on the session) stops a running session and removes it; the Maintainer session and an issue's own session can't be deleted there. *Open in Terminal.app* needs a running session and permission for Workstation to control Terminal (System Settings › Privacy › Automation). tmux errors: check `tmux ls` in a terminal and install tmux with Homebrew if it's missing.

## Fix with Maintainer didn't start {#console-dev}
keys: terminal.devNotRunning, terminal.devClaudeExited, terminal.devNotClaude, terminal.emptyPrompt
The prompt is typed into the pinned `ws-console-dev` terminal only when Claude is the program running there. Open **Maintainer** in the sidebar, press **Refresh with handoff**, then try again.

## Feedback errors {#feedback-errors}
keys: feedback.noteNeeded, feedback.noteShortened, feedback.notFound, feedback.notFoundId, feedback.badStatus, feedback.needSha, feedback.pickOne, feedback.badIds, feedback.closed, feedback.autoCrash
A report needs a note; it's kept as written (line breaks and markdown) up to 20,000 characters — a longer note is cut there and the dialog says so, so put long logs in a file and reference it. `scripts/feedback.sh fixed <id> <sha>` needs a real commit (7–40 hex characters). Items already fixed or closed can't be sent to Maintainer again. *server stopped with runs in flight* is an automatic report after a restart interrupted runs — check that the requeued work finished.

## A Guide file isn't in this build {#guide-planned}
keys: guide.notInBuild
The file belongs to a part of Workstation that isn't in this checkout. Nothing to fix.

## A session tool call was refused {#session-tools}
keys: session.freshRunning, session.waitNeedsFindings, session.waitNeedsBlocker, session.badPrUrls, session.badPage, session.badStage, session.badTicket, session.noReview, session.reviewReadBack, session.reviewFailed, session.notAReview, session.reviewWhichPr, session.reviewInvalid, session.titleEmpty, session.testNeedsClaude, session.nothingToAttach, session.testFileMissing, session.testNeedsSteps, prs.unreadable, prs.badRef, prs.badLink, session.ghUnreadable, session.badOwner, session.titleRequired, session.proposalInvalid, session.proposalBlocked, session.badState, session.cantMove, session.unknownTool, session.dataSourceRequired, session.dataNoSource, session.dataQueryRequired, session.dataUnknownTool, data.noIndexes, session.issueRequired, session.issueNotFound, session.takenOver, session.issueClosed
These come back to Claude inside a session (from Workstation's `workstation` MCP tools), and Claude usually fixes the call itself. A proposal is refused while an approval is posting — wait for it to finish. If one keeps failing, look at the session's terminal on the page. The data tools (`data_sources`, `data_tables`,
`data_describe`, `data_query`) read your own Data sources: a "No data source" error lists the refs that exist; a
source added after the session started is found anyway (the list is read on every call).

## Can't send to a session or answer it {#session-send}
keys: session.shellNotClaude, session.notClaude, session.notAsking, session.pickEach, session.emptyMessage, session.badKey
Typing from Workstation (re-check, join notices, wrap-ups) goes into Claude Code; a shell terminal or a pane running something else is refused — restart it (Claude resumes its conversation). Allow / Deny only work while Claude shows its "Do you want to proceed?" prompt; if it already moved on, the card disappears on its own.

## A session won't start {#session-start}
keys: session.badSessionId, session.unsafePath, session.badEnv
Workstation only puts validated values (a Claude session id, plain absolute paths) into the command it starts. These mean something in the data folder or config has an unexpected value: check `data/sessions/` and the terminal row, then press Start again (Fresh conversation starts a new Claude session if the stored id is broken).

## Approve all / incident members {#incident}
keys: incident.nothingReady, incident.onlyMembers, incident.badJoin, incident.approvalInFlight

**Symptom:** *Approve all* says nothing is ready, or a session's `set_status … joined` is refused.

**Cause:** no item in the incident has a reply card yet (the session is still investigating, or every item is waiting/closed); `joined` is only for items that are members of an incident; or an item's approval is still running.

**Fix:** wait for the reply cards (or ask the session in its terminal to propose them), then Approve all. To mark something as covered by the incident, it has to be a member — items that started their own incident are answered by their own session.

## A page shows "hit an error" {#page-crashed}
keys: banner.pageCrashed

**Cause:** the page threw while rendering (often the UI reading a field the server no longer sends). Only that page is replaced; the sidebar and other pages keep working. The error text is shown under the message and in the browser console.

**Fix:** open another page and come back, or hard-reload (the bundle may be older than the server). If it keeps happening, use **Report a problem** — the error text tells the Maintainer where to look.

## A data source can't be reached {#data-unreachable}
keys: data.unreachable, data.unreachableRecent, data.consoleUnreachable

**Cause:** the database didn't accept a connection: `timeout expired`, `ECONNREFUSED`, `ENOTFOUND` or Redis `Connection is closed`. Even `select 1` fails, so the query isn't the problem. Usually the VPN is off or has dropped, or the database host is down. After a failed connection Workstation waits 30 s before trying that source again, so a session doesn't spend 10 s on every retry. The Data page shows *can't connect* on the source, with the last error and when it last worked. *Workstation server didn't answer* means the session's tool couldn't reach Workstation itself, usually because it was restarting.

**Fix:** reconnect the VPN, then press **Test** on the source, or wait 30 s and query again. A session falls back to KwikScout (kwik-db) or SigNoz in the meantime.

## The query ran past its time limit {#data-statement-timeout}
keys: data.statementTimeout

**Cause:** the database ran the query and cancelled it at the time limit (10 s for sessions). The connection is fine. Common causes are a scan over a big table (`orders`) without an indexed filter, or a time range that's too wide.

**Fix:** run `data_indexes` on the table and filter on an indexed column, narrow the time range, or add a LIMIT.

## A closed ticket still shows its reply card {#left-with-card}
keys: issue.leftWithCard
The ticket left the open oncall filter in Jira while its reply card was still unposted. The issue stays on the page with its card, and its session reads the ticket and either keeps the card (post it with Approve) or marks the issue done.

## The Maintainer got a "Maintenance pass due" line {#maintenance-due}
keys: maintenance.due
Every two weeks, or sooner after a burst of commits, Workstation asks the idle Maintainer for one cleanup pass over Workstation repo and both skills (MAINTENANCE.md). It records the pass with `scripts/maintenance.sh done`; `GET /api/maintenance` shows when the next one is due.

## Machine, Notes or the Maintainer queue refused a click {#m2-refused}
keys: machine.notHeavy, machine.quitHeld, machine.notLeftover, machine.awakeCancelled, machine.awakeFailed, machine.notDiskItem, maintenance.noMaintainer, brain.needsSource, sleep.noAnswer, knowledge.notFound, knowledge.decided, knowledge.noFile, ask.empty, ask.failed, notes.badName, notes.notFound, pm.notFound, pm.decided, pm.fieldsRequired, pm.tooMany
Machine only quits an app in its heavy list and kills a process in its leftovers list, as of the last 30 s sample; a note name is a plain `.md` file in the notes folder; a proposal is accepted or rejected once. The page was older than the server's state.

**Fix:** reload the page and try again.

## No team plugin set up {#team-missing}
keys: team.missing, team.noClose, banner.noTeam

Team rules (Jira filter, Slack channels, close paths, test recipe) come from the team plugin's `workstation.json`.
Open **Setup**, choose the team plugin folder (e.g. `~/workstation-teams/checkout`), apply, restart. A missing
`jira.closes` entry means the plugin doesn't define that close: add it to `workstation.json`.

## Atlas refuses a change or a key {#atlas}
keys: atlas.noItem, atlas.badPath, atlas.needsTitle, atlas.badTopic, atlas.noSession, atlas.sessionFolderGone, atlas.nothingToDo, atlas.noDecision, atlas.decided, atlas.notApplied, atlas.undoStale, atlas.keyFields, atlas.noKey, atlas.keyMissing

**Cause:** a decision names a file outside the knowledge folders, was already decided, its file was edited so its change can't be found to undo, or a key isn't saved (or its Keychain value was removed). **Fix:** reload the Atlas page; save the key again under Keys; a session asks atlas_find for the right item or key name.

## Update {#update}
keys: update.upToDate, update.noBranch

**Symptom:** Update says *Already up to date*, or an update didn't finish. **Cause:** main had nothing new by the time you clicked; or the update waited on running Claude work, or hit a conflict. **Fix:** read `data/update.log`. A Maintainer merge in progress shows on the Maintainer page: Discard is always safe, then Update again. *No branch … ahead of main*: that branch was merged or deleted since the list loaded.
