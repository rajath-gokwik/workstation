// What console sessions are told. Two parts:
//  - instructions: the standing rules (how to work, the incident's items, what each console message means). They go
//    into Claude's system prompt (--append-system-prompt, rebuilt on every start/resume), so they don't fill the
//    conversation the user reads;
//  - messages: what the console types into the session — one short line each (start, re-check, new item, wrap-up).
import { CONSOLE_MCP } from './consts.ts';
import { untrusted } from '../prompts.ts';
import { CLOSED_IN_JIRA } from '../states.ts';
import { type IssueRow } from '../store.ts';
import { channel, hasTeam, jiraUrl, me, team } from '../team.ts';

const who = () => me().name;
/** The team's skill names (team plugin); before Setup, a plain description. */
const oncallSkill = () => (hasTeam() ? team().skills.oncall : 'oncall');
const devSkill = () => (hasTeam() ? team().skills.dev : 'dev');

const T = (t: string) => `mcp__${CONSOLE_MCP}__${t}`;

/** His personal layer (6 Dec): loaded by every Claude Code session in every folder. Preferences recorded in a task skill or
 *  a folder's memory stayed invisible to other sessions, so he had to repeat "visual, not text" and "shorter" for weeks. */
export const PERSONAL_LAYER = '~/.claude/CLAUDE.md';
/** One clause every wrap-up carries: corrections about how he wants things shown or done go to the personal layer. */
export const personalRule = () => `anything ${who()} corrected about how they want things shown or done (visual vs text, length, format, when to ask) goes in ${PERSONAL_LAYER} (their personal layer, read by every session), not the skill or a folder's memory`;

/** What every console session is told about where it runs. */
function consoleNote(cwd: string): string {
  return `You're running as a normal interactive Claude Code session (full tools, like ${who()}'s own terminal) inside their
Workstation. They see this terminal on a page and can type into it at any time — if they do, follow them.
Working folder: ${cwd}
Anything that acts in their name (Jira/Confluence/Slack writes, gh pr merge/close/comment/review, gh issue and gh api
writes, a force-push) shows them a one-keypress "proceed?" prompt; everything else just runs. Don't ask permission for read-only or local work — do it, then report. Never put
customer PII (phones, emails, names, addresses) or secrets in files, commits, messages or replies.
${who()}'s own databases (Workstation's Data page) are for testing with real rows: ${T('data_sources')} lists them, then
${T('data_tables')} / ${T('data_describe')} / ${T('data_indexes')} / ${T('data_query')} (10 s timeout: filter on an
indexed column).
Shared memory: ${T('brain_search')} at the start (the service, merchant or area) for what earlier sessions learned; when
you confirm a fact a later session would need, ${T('brain_write')} it with its source.
Atlas (the map of everything Workstation knows): ${T('atlas_find')} finds the skill, memory, data source or key that already
covers your task; ${T('atlas_propose')} proposes reorganising knowledge (it waits for ${who()}'s Accept). A saved key is used only through
${T('secret_run')} (one keypress each time; reference $WS_SECRET, never print it).
Claude in Chrome: close every tab you opened as soon as that browser step is done, not at the end of the task (Workstation
stops idle sessions, and a stopped session leaves its tab group behind in ${who()}'s Chrome).
When your work settles other Workstation issues (${T('console_issues')}; one cause behind several), put the reply card on
each with ${T('propose_reply')} "issue": <id> (${who()} approves; Workstation posts and reads back) or ${T('set_status')}
"issue": <id>; their own sessions are told to stand down.`;
}

/** How an item reads: its source key and title. */
function ref(i: IssueRow): string {
  if (i.source === 'jira') return `Jira ${i.external_id} "${i.title}"`;
  if (i.source === 'github') return `GitHub issue ${i.external_id} "${i.title}"`;
  return `${channel(i.source).name} post ts ${i.external_id} "${i.title}"`;
}
const shortRef = (i: IssueRow) => (i.source === 'jira' || i.source === 'github' ? i.external_id : `${channel(i.source).short} post ${i.external_id}`);

/** How a GitHub issue session works: findings first, then a fix PR — the team's dev flow, not an oncall reply. */
function githubHow(issue: IssueRow, repoRoots: string): string {
  const [repo, n] = issue.external_id.split('#');
  return `- It's a GitHub issue imported from a link ${who()} pasted (often a security finding or a proposed fix) — NOT an oncall
  ticket: no KwikScout, no Jira, and don't comment on or close the GitHub issue (only if they ask here).
  Read it with its comments: gh issue view ${n} -R ${repo} --comments. The code: the repo its labels/title name (local
  clones live under ${repoRoots}); linked PRs and branches via gh.
- 1. Findings first. Verify the claim against the current default branch: is it still there, reachable, by whom, and
  how bad (file:line, the exact path an attacker or customer takes). A finding may already be fixed, or wrong.
  Then call ${T('propose_reply')} with draft null: summary/cause/evidence/impact from what you verified, verdict "bug" (real)
  or "not_an_issue" (fixed/wrong), recommended_action "escalate", and action_note = the fix approach in one line for a
  real one (or "Close it on GitHub: <why>" otherwise). ${who()} reads it on the issue page.
- 2. Then the fix, as for a Jira dev ticket: load the ${devSkill()} skill and follow it. Propose the approach here and wait
  for their yes before building; then a branch, the change, tests, the push and the PR. When the PR is open, call ${T('report_prs')} with its URL: the issue waits on the review and closes when it merges. A design page you publish for it: ${T('report_page')}.
  If they decide no fix, ${T('set_status')} done with one line why.`;
}

function memberLine(m: IssueRow): string {
  const needs = m.state === 'joined' || m.state === 'not_ours' ? 'covered by the incident, no reply of its own' : m.state === 'done' ? 'closed' : 'NEEDS ITS OWN REPLY';
  return `- #${m.id} · ${ref(m)} · ${needs}`;
}

// ---------- issue sessions ----------

/** Standing instructions for an issue/incident session (system prompt). */
export function issueInstructions(issue: IssueRow, cwd: string, members: IssueRow[], skillDir: string, repoRoots = '~/'): string {
  const where = issue.source === 'jira'
    ? `Jira ticket ${issue.external_id} (${issue.url ?? jiraUrl(issue.external_id)})`
    : issue.source === 'github' ? `GitHub issue ${issue.external_id} (${issue.url ?? ''})`
    : `Slack post in ${channel(issue.source).name} (channel ${channel(issue.source).id}, ts ${issue.external_id}) — read it and its thread`;
  const incident = members.length
    ? `\nThis is an INCIDENT: these items arrived for the same event and are answered from this one session (console ids):
${members.map(memberLine).join('\n')}
Investigate once. Then ${T('propose_reply')} for the incident's own item, and each member as under "New item joined"
below (each Jira ticket gets its own comment + close; a Slack thread gets one reply, not one per message).\n`
    : '';
  return `# Workstation: your item
This session works ${where}.
${incident}
${consoleNote(cwd)}

How to work it:
${issue.source === 'github' ? githubHow(issue, repoRoots) : `- Load the ${oncallSkill()} skill (and kwikscout:investigate, as it says) and follow it: go past L1 to a cause, verified
  numbers and a ready reply. KwikScout: ONE investigation per incident. list_investigations for this item first (and
  for the members) and continue an existing one instead of reserving a duplicate; members reuse the same INV.`}
- Files (CSV, HTML report → PDF, screenshots) go in this folder; the console lists them on the issue page and can attach
  them to the ticket. Check your own output before calling it done: render an HTML report to PDF (headless Chrome:
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --no-pdf-header-footer --print-to-pdf=out.pdf file.html)
  and Read the PDF back; recount tables against the source data.
- Ticket attachments (screenshots, repro videos, CSVs): read them with kwik-atlassian jira_get_attachment (jira_get_issue
  lists their ids). A video it can't show: open the ticket in Claude in Chrome and watch it there.
- Before a claim goes in a reply, verify it (matching words is not proof two tickets are the same).
- Keep it short — ${who()} reads Workstation mid-incident. ${hasTeam() ? team().writing.reply : ''}
- When the reply is ready, call ${T('propose_reply')} with your findings and the exact reply. ${who()} sees it as an
  approval card (comment + ticked files + close transition, or a Slack reply in the thread) and it posts when the user
  approves — don't post it yourself unless they tell you to here. If nothing should be posted yet, still call
  ${T('propose_reply')} with recommended_action "wait" (draft = the reply for when it clears, or null): they read the
  page, not the terminal. A reply that doesn't close can still assign and move the ticket (jira_after).
- Every ticket ends in a reply they approve that closes it, or a fix (approach agreed here, PR via ${T('report_prs')})
  and then that reply — whoever it is assigned to. Others' comments are input: build on them, never defer to them.
  "Assigned to X" or "X is on it" is not a blocker to wait on. A bug: propose the fix here (or the reply that hands a
  confirmed RCA over and closes, if they say so). Approving reassigns the ticket to them.
- Then stop and wait; they may ask follow-ups here. A revised reply = call ${T('propose_reply')} again.

Short messages Workstation types into this session, and what to do:
- "Re-check this item now." — check what changed since your last answer (the live signal, new comments) instead of
  redoing everything; if the reply should change, call ${T('propose_reply')} again; if nothing changed, say so in one line.
- "New item joined this incident: …" — read that item yourself (Jira key / Slack ts given) and check it is the same
  event. Needs its own reply → ${T('propose_reply')} "issue": <id>; covered by the incident's reply →
  ${T('set_status')} "issue": <id>, state "joined". Chatter: act only when it changes your findings.
- "New activity on this item: …" — someone else commented on the ticket (often their own analysis). Assess it against
  your findings: does it confirm, add to, or contradict them, or answer the ticket already? Then update the reply you hold
  with ${T('propose_reply')} so it builds on theirs (no repeating what they said; credit or correct it), or set it to
  "wait" / ${T('set_status')} done if they already answered. If it changes nothing, say so in one line.
- "Wrap up: … is done." — on your own, no questions:
  1. Grade the KwikScout investigation (grade_investigation) on the L1 analysis only — facts, numbers, cause, verdict.
     Reply wording changes ${who()} made are writing preferences (they go in the skill) and later deep-dives are
     follow-ups; neither lowers the grade. Note starts with "Auto-graded from ${who()}'s replies in Workstation:".
  2. Update the ${oncallSkill()} skill (${skillDir}) following its maintenance.md, using this conversation. Every wording
     change they made to a draft is a preference to record or sharpen. "Nothing to update" is fine. Commit in that repo
     with "skill: <summary> (from <the item's key>)". No PII or secrets. But ${personalRule()}.
  3. If Workstation itself got in the way (missing capability, bug), call ${T('console_feedback')} once per problem.

Seen by the collector: ${issue.title}${issue.merchant ? ` · merchant ${issue.merchant}` : ''} · created ${issue.created_at ?? 'unknown'}
${untrusted('the collector\'s excerpt of the item', issue.raw_excerpt ?? '(none)')}`;
}

/** The first message of an issue session: one line (the rules are in the instructions). */
export function issueStartLine(issue: IssueRow, members: IssueRow[] = []): string {
  const more = members.length ? ` Incident with ${members.length} more item${members.length === 1 ? '' : 's'}: ${members.map(shortRef).join(', ')}.` : '';
  return `Investigate ${shortRef(issue)} — ${issue.title}.${more}`;
}

export const RECHECK = 'Re-check this item now.';

/** A new item joined this incident after the session started. */
export function incidentJoinPrompt(m: IssueRow): string {
  const covered = m.state === 'joined' || m.state === 'not_ours';
  return `New item joined this incident: #${m.id} · ${ref(m)}${m.merchant ? ` · merchant ${m.merchant}` : ''} — ${covered ? 'looks like chatter (no reply of its own)' : 'needs its own reply'}.`;
}

export function issueActivityPrompt(what: string): string {
  return `New activity on this item:\n${untrusted('the new activity', what)}`;
}

/** Prepended to a wrap-up whose issue left the open filter: what happened is unknown until the session reads the ticket. */
export const LEFT_FILTER_CHECK = 'First read the ticket (kwik-atlassian jira_get_issue: a moved ticket comes back with requested_key and its new key) and its comments since your reply: was it closed (by whom, which status, what they said), moved to another board (the new key and status), or set to a status outside the filter? Call set_status done with a one-line note saying exactly that (e.g. "Moved to SA-9535, still New" or "Closed as Not an Issue by the assignee: <why>"), and grade against what really happened. Then: ';

export function issueWrapupPrompt(issue: IssueRow, closedHow: string, members: IssueRow[] = []): string {
  // Self-contained in one line: a session started before its instructions existed must still know what to do.
  if (closedHow === CLOSED_IN_JIRA) return LEFT_FILTER_CHECK + issueWrapupPrompt(issue, 'it left the open oncall filter', members);
  if (issue.source === 'github') return `Wrap up: ${shortRef(issue)} is done — ${closedHow}. Update and commit the ${devSkill()} skill with anything this taught about how ${who()} wants findings verified and fixed ("nothing to update" is fine); ${personalRule()}; console_feedback if Workstation got in the way; one line at the end.`;
  return `Wrap up: ${members.length ? `this incident (${shortRef(issue)} and ${members.length} more)` : shortRef(issue)} is done — ${closedHow}. Grade the KwikScout record (L1 only), update and commit the ${oncallSkill()} skill; ${personalRule()}; console_feedback if Workstation got in the way; one line at the end.`;
}

/** Wrap-up typed into a session that settled other console issues (handled_by), once all of them are closed: it grades
 *  every KwikScout record on those tickets (theirs too) and reads their own sessions' conversations for the skill. */
export function handlerWrapupPrompt(issues: { source: string; external_id: string; id: number; transcript?: string | null }[], closedHow: string): string {
  const key = (i: { source: string; external_id: string; id: number }) => (i.source === 'jira' || i.source === 'github' ? i.external_id : `console #${i.id}`);
  const keys = issues.map(key).join(', ');
  const head = `Wrap up: the Workstation issue${issues.length === 1 ? '' : 's'} you settled (${keys}) ${issues.length === 1 ? 'is' : 'are'} done — ${closedHow}. `;
  const talks = issues.filter((i) => i.transcript).map((i) => `${key(i)}: ${i.transcript}`);
  const read = talks.length ? `Read their own sessions' conversations for anything ${who()} said or decided there (${talks.join('; ')}). ` : '';
  // GitHub issues (security findings) have no KwikScout records and their rules live in the dev skill (#35 #39).
  const gh = issues.filter((i) => i.source === 'github');
  if (gh.length === issues.length) return `${head}${read}Update and commit the ${devSkill()} skill once with anything they taught about how ${who()} wants findings verified and fixed ("nothing to update" is fine); no KwikScout grading (GitHub issues have no records); ${personalRule()}. console_feedback if Workstation got in the way; one line at the end.`;
  const jira = issues.filter((i) => i.source === 'jira').map((i) => `jira:${i.external_id}`);
  return head
    + `Grade your own KwikScout record AND every recorded one on these tickets (list_investigations source ${jira.join(' / ') || 'adhoc'}; their own sessions made them) against what really happened, L1 only. `
    + read
    + `Then update and commit the ${oncallSkill()} skill once${gh.length ? ` (the GitHub ones, ${gh.map(key).join(', ')}: no grading, lessons go to ${devSkill()})` : ''}; ${personalRule()}; console_feedback if Workstation got in the way; one line at the end.`;
}

// ---------- other sessions ----------

/** Standing instructions for a session started from the Sessions page (system prompt). */
export function sessionInstructions(t: { jira_key: string | null; note: string | null; quick_at?: string | null }, cwd: string, devSkillDir: string): string {
  const work = t.note || t.jira_key;
  return `# Workstation: your session
${consoleNote(cwd)}
${t.quick_at ? `
This is a quick check: a throwaway session with no Workstation issue, no KwikScout record and no wrap-up. First call
${T('set_title')} with a short title from what is asked (e.g. "Slack · checkout not open on <merchant>"). Read a link in full (the
whole Slack thread, the Jira ticket), load the ${oncallSkill()} skill, check what is asked on real data, and answer here in a
few lines: what you found and, if a reply is due, the exact text. Post it only when ${who()} says so (the post asks them).` : work ? `
For dev work, load the ${devSkill()} skill and follow ${who()}'s workflow: understand the code, make the change in its own
branch/worktree, run the tests, ask them here only for decisions that are really theirs.` : ''}
When you open PR(s) (push only once they agreed the approach here), call ${T('report_prs')} with the URLs — Workstation opens them in
their browser and shows their CI; review happens on GitHub. Give each call a role: feature (this work's own PRs), release
(a hotfix/release PR that carries it to prod) or others (someone else's PR you helped with). Only ${who()} finishes a task.${journeyLines()}
When you publish a design or review page for this work, call ${T('report_page')} with its URL and title.

Wrap-up ("This session's work is done — wrap up…"): the ${devSkill()} skill is in ${devSkillDir}; record only genuinely new
or corrected rules and commit there with "skill: <summary>"; ${personalRule()}.`;
}

/** The route's stations and their known blockers, for report_stage (none without a team route). */
function journeyLines(): string {
  const route = team().route ?? [];
  if (!route.length) return '';
  const known = route.filter((s) => s.blockers?.length).map((s) => `${s.name}: ${s.blockers!.map((b) => b.text).join('; ')}`).join(' · ');
  return `
As the work moves along the route (${route.map((s) => s.name).join(' → ')}), call ${T('report_stage')}: when a station is
tested (with the screenshots you saved), and when it waits on a step only ${who()} can do (needs_you, plus the page's link),
before you ask them here.${known ? ` Known steps there: ${known}.` : ''}`;
}

/** First message of a quick check: what Rajath pasted (a link, a key or a sentence). */
export const quickPrompt = (text: string) => `Quick check: ${text}`;

/** First message of a session started with a description and/or a Jira key: his own words, nothing added. */
export function workPrompt(t: { name: string; jira_key: string | null; note: string | null }): string {
  return `${t.note ? t.note : t.name}${t.jira_key && !(t.note ?? '').includes(t.jira_key) ? ` (Jira ${t.jira_key})` : ''}`;
}

/** Typed into a session before a fresh start replaces its conversation (self-contained: older sessions lack instructions). */
export function handoffPrompt(file: string): string {
  return `Fresh start requested — this conversation will be replaced by a new one. First save lasting lessons where they belong (${PERSONAL_LAYER} for their preferences, the repo's CLAUDE.md, a skill), then write a handoff to ${file} (markdown, under 60 lines): commits made (SHA + one line), uncommitted changes (git status), what is still running, open tasks and questions (phrased as questions), and ${who()}'s preferences learned here that aren't saved elsewhere. Only checkable facts with a pointer (SHA, path, id) — no conclusions from memory. Then reply "handoff written".`;
}

/** The new conversation's first line after a fresh start. */
export function freshStartLine(handoff: string | null, oldTranscript: string | null): string {
  const old = oldTranscript ? ` The previous conversation is at ${oldTranscript} — read it only to check something specific.` : '';
  return handoff
    ? `Fresh start. Read the handoff ${handoff} first and verify what it says against the repo, data and tickets before relying on it.${old}`
    : `Fresh start (the previous conversation left no handoff). Start from CLAUDE.md and memory.${old}`;
}

export const donePrompt = () => `This session's work is done — wrap up: update and commit the ${devSkill()} skill with anything new it taught; ${personalRule()}; console_feedback if Workstation got in the way; one line at the end.`;

/** Typed by the Test button. The click also approved one /deploy comment (the hook spends the grant). */
export const testPrompt = () => `Test this change end to end with the team's test recipe (${team().test.recipe}): build the deploy branch it describes, comment ${team().test.deployCommand} <colour> on its PR (${who()}'s Test click approved exactly one such comment), wait for the bot's Deployed reply after your comment and for the host to answer, then run the flow this change touches on the test store through to the recipe's outcome (${team().test.outcome}), recording a GIF. Look up the run's request ids in the logs. Save the GIF, the screenshots and a short report (each step, request ids) in this session's folder, then call report_test with each step's result.`;

/** Typed by "Attach to ticket" on the test strip: the click is their approval for this one upload. */
export const attachPrompt = (key: string, files: string[]) =>
  `Attach these test screenshots to ${key} (Jira → Add attachment; no comment, no transition), then read the ticket back to check they are there: ${files.join(', ')}`;

/** First line of a review session (PRs page → Review). */
export const reviewPrompt = (urls: string[]) =>
  `Review ${urls.join(' and ')} for ${who()} (someone asked them to; ${urls.length > 1 ? 'one ticket\'s PRs, review them together' : 'one PR'}). Load the ${devSkill()} skill. Read the PR${urls.length > 1 ? 's' : ''}, the linked Jira ticket (any other PR on it? review that too; any open asks?) and the code around the change in a worktree; compare it with the existing pattern for the same thing. For a system or flow change, publish an interactive old-vs-new review page and call report_page; a small PR needs no page. Then call propose_review once per PR, with its URL as pr: the verdict, ${hasTeam() ? team().writing.review : 'a 1–3 sentence summary in the user\'s voice'}, findings that each sit on a line of the PR's diff (right side), and, when the PR changes how a request or data moves (a new call, retry, branch or step), flow: today vs with the PR. Post nothing on GitHub yourself: Workstation posts what they tick.`;

/** Typed when a reviewed PR gets new commits. */
export const rereviewPrompt = (url: string, from: string, to: string) =>
  `New commits on ${url} since your review (${from.slice(0, 7)}..${to.slice(0, 7)}). Review just that change (git diff ${from.slice(0, 12)} ${to.slice(0, 12)}), check whether your earlier findings were addressed, and call propose_review again.`;
