---
section: overview
title: How Workstation works
---
A local web app (`127.0.0.1:4310`) where oncall work arrives and Claude Code works on it. Anything posted in your name waits for your OK. **Home** lists only what needs you now; each row opens the page that owns it.

## Issues arrive {#arrive}
The **watcher** reads your Jira oncall filter and the Slack channels. It's off by default; **Refresh** runs it once. A cheap headless run groups what it finds into **incidents**: one event is one incident, however many alerts and posts it caused. GitHub issues come in only when you import a link.

## A session works on each one {#session}
Each incident gets one **interactive Claude Code session in tmux**, in `~/oncall-work/issues/<id>/`, with the checkout-oncall skill. It's the same CLI as your terminal, and the page shows its live terminal. It investigates and proposes one reply per ticket or thread. Sessions survive restarts and reboots. **Sessions** in the sidebar are everything else: Claude in any folder, for dev work. **Maintainer** works on Workstation itself.

## You approve, Workstation posts {#approve}
A proposed reply shows as a **card**. Approve it and the executor posts exactly that text, with the files and status change you ticked. Then it reads the ticket or thread back. The issue is done only when the read-back matches. Other actions in your name (Jira and Slack writes, GitHub writes, force-pushes) pause for one keypress: **Allow / Deny**. Once you allow one, its screenshots to the same conversation and status changes on the same ticket follow for 10 minutes without asking.

## Then it wraps up {#wrapup}
When every item of an incident is closed, its session grades the KwikScout investigation and updates the oncall skill. Dev sessions update the checkout-dev skill. Every session also reads and writes the **brain**: facts with their source. Each night the **Scribe** reads the day's sessions and writes what they learned. **Atlas** shows all of it.

## Home {#home}
What needs you now, one row each; the row opens the page that owns it.

- **Check**: paste a link, ticket or question; a new session looks at it (Quick check).
- **Refresh ▾**: reads Jira and Slack once; the menu checks one source or imports a GitHub link.
- **Watcher**: keeps reading every few minutes; off after every restart.

## Issues {#issues}
- **Add Jira ticket**: one ticket by key becomes an issue and its session starts.
- **Show not ours**: also lists what was routed to another team.
- **j / k / Enter / o**: move, open, open the ticket.
- **Refresh ▾ / Watcher**: as on Home: read Jira and Slack once, or keep reading every few minutes.

## Issue page {#issue}
- **Approve and comment**: posts the card's text, files and status change, then reads the ticket back.
- **Edit**: change the reply before approving. **Copy**: the text to your clipboard.
- **Re-check**: the session looks at the live signal again. **Ignore**: drop the issue.
- **Reply**: type a line to its session. **Resume**: start a stopped session again. **Details**: the cause and evidence.
- **Twin**: its guess at what you'll do with the card; **Use twin's edit** only fills the edit box. **How it was found**: each dot opens one step of the investigation.

## Tasks and session page {#session-page}
- **Pinned** stay at the top and in the sidebar; **Active** is what you touched in the last 2 days; older ones fold into **Shelf**. Nothing leaves unless you finish it.
- **☆ / ★**: pin or unpin. **+ Quick**: a session for one question. **+ New**: a session in any folder.
- **Show brief**: what the session was asked. **Finish** (or × on Tasks): dev work wraps up (updates the dev skill), then the session is removed; the conversation stays on disk. Until then idle sessions pause in the background.
- **Test**: runs the team's test recipe; your click approves its one /deploy comment.
- **Top of a session**: the route with ✓ tested per station, an amber **Your step** bar when it waits on you, PRs by role (feature, release, others'), and **Sent**: what went out in your name.
- **+ Link ticket**: ties a Jira key to a session that has none. **N PRs ▾ / Page ↗ / Sent N ▾**: its PRs, the page it published, what went out in your name.
- **Diff**: everything not pushed yet. **Refresh with handoff**: a new conversation picks up from a handoff. **⋯**: Terminal.app, folder path, attach command, stop.
- **Allow / Deny**: answers a paused action in your name.

## Reviews {#reviews}
- **Refresh**: reads the board's Code Review tickets. **+ Add**: a PR link or ticket key.
- **A row**: opens its review. **Review**: starts a session that reviews the PR and proposes findings.
- **Approve / Request changes / Comment**: the verdict; tick the comments to send.
- **Release**: the ticket's Fix version from Jira (its date; — when none is set).
- **Today / With this PR**: the flow before and after the change.
- **… & post**: posts exactly what's ticked as one GitHub review and reads it back.

## My PRs {#prs}
- **Refresh**: re-reads your open PRs and their checks. **A row**: opens its session, or the PR on GitHub when it has none.
- **N deploy PRs ▸**: your deploy-only PRs ("DO NOT MERGE", "chore(deploy): …"), folded away.

## Atlas {#knowledge}
What Workstation knows, in two kinds. **Skills** say how to work: Personal (`~/.claude/CLAUDE.md`, read by every session), your writing and pages skills, the team's checkout-oncall and checkout-dev, and plugins'. **Facts** say what is true (how a system behaves, a migration's state, who owns what), each with its source and one topic, or **General**.

- **A topic** (a star; bigger = more sessions in 30 days, one small moon per fact, brighter for a fact from the last day; the crew circle You; **▶ Replay 30 days** grows the month and flies them to the topics they just wrote facts for): its facts, its sessions (click one to open it, or resume it in a new session), the skill section about it, and **What a new session is told**.
- **General facts** go into every new session. **Skills**: click one for its files and sections.
- **The crew**: the **Scribe** (each night: adds, corrects or retires facts, changes a skill line instead of adding a second one, tags sessions with topics, adds topics), the **Briefer** (a new session gets the General facts and, for each topic its name or description mentions, that topic's facts, skill section and last 3 sessions) and the **Maintainer**.
- **Done by the crew**: what they changed, each with **Undo**. **Needs your check**: a change only you can judge (a session's rewrite of a skill or CLAUDE.md, or a nightly change that reverses a rule); **Apply / Skip**.
- **Chat about how this is organised**: one session to talk the structure through; it checks what you say against the files. **▶ Replay 30 days**: plays how your topics grew.
- **Data sources, tools and keys**: what sessions can reach; **Save key** stores a key in the Keychain for `secret_run` (one keypress per use).

## Maintainer page {#maintainer}
The Maintainer is the session that works on Workstation itself. Its buttons:

- **Fix**: sends one feedback item to the Maintainer to fix.
- **Accept / Reject**: only proposals that need your call wait here; fixes go straight to the Maintainer to build.
- **Run maintenance**: the one button for all of it (it also runs every 2 weeks): fixes every open feedback item, then cleans up what small fixes left behind in the repo, the skills and your rules, then a look-only walkthrough of every page whose findings go to the Maintainer. Hover it for when it runs next.
- **Refresh with handoff**: when the conversation gets long, the session writes a handoff and a new conversation picks it up.
- **⋯**: copy the attach command or stop the session.

## Machine, Notes, Data {#tools}
**Machine** keeps the Mac from freezing: at yellow memory pressure the queue waits, and when it lasts 2 min with swap growing (or turns red) the longest-idle session stops; **Stopped for memory** counts them per session (**Times** shows when); a low disk lists what is safe to clear. **Stay awake with lid closed** keeps sessions running with the lid shut (macOS asks for your password; amber in the sidebar while on). **Quit** in the memory map closes a heavy app; **Clear** removes what's safe on a low disk. **Notes** are your own Markdown files (**+ New**); sessions write them only when you ask. **+ Add source** adds a database to **Data**. **Data** holds your databases: prod is read-only, passwords stay in the Keychain; **24 h / 7 days** sets the range of each source's query bars.

## Setup {#setup}
- **The checks list**: what Workstation needs (CLIs, team plugin, folders) and whether each is in place ("Ready" when all are).
- **Preview changes**: with **Dry run** ticked, lists what setup would change; untick it to **Run setup**.
