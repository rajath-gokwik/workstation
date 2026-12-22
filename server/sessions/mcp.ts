// The console's stdio MCP server for every console session ("oncall-console"), started by claude via --mcp-config.
// Its tools hand results back to the console (loopback + bearer token read from the data dir): the reply card,
// status, PR links, console feedback — plus, on issues, the report tools (save_query, join_files, summarize_file), and
// on every session Rajath's own Data sources (data_sources/tables/describe/indexes/query; the source's env decides writes).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { CONSOLE_MCP, PROPOSE_REPLY_HELP } from './consts.ts';
import { msg } from '../messages.ts';

type Json = Record<string, unknown>;

/** Report tools (issues): data goes from KwikScout straight into CSVs in the issue folder, never through the conversation. */
export const REPORT_TOOLS = [
  {
    name: 'save_query',
    description: 'Run ONE KwikScout read query (same rules as kwik-db run_query: one flat SELECT on one table, or a Mongo find) and save '
      + 'its rows straight into a CSV in this issue\'s folder — the rows do NOT come back to you, only a count, the columns '
      + 'and a 3-row preview. At most 500 rows per query: if capped, query the rest in narrower windows with append: true.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['source', 'file'],
      properties: {
        source: { type: 'string', description: 'KwikScout datasource name (list_datasources).' },
        sql: { type: 'string', description: 'SQL sources: one flat SELECT on one table.' },
        find: { type: 'object', description: 'Mongo sources: {collection, filter, projection, sort?, limit?}.' },
        file: { type: 'string', description: 'CSV file name, e.g. refunds.csv.' },
        append: { type: 'boolean', description: 'Append to the file (same columns) instead of replacing it.' },
      },
    },
  },
  {
    name: 'join_files',
    description: 'Left-join two CSVs in this issue\'s folder on a column and write a new CSV (every left row once; when several right rows '
      + 'match, their values are listed, separated by "; "). Use it instead of SQL joins, which KwikScout doesn\'t allow.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['left', 'right', 'left_on', 'right_on', 'out'],
      properties: {
        left: { type: 'string' }, right: { type: 'string' }, left_on: { type: 'string' }, right_on: { type: 'string' },
        columns: { type: 'array', items: { type: 'string' }, description: 'Right-side columns to add (default: all but the key).' },
        out: { type: 'string', description: 'Output CSV name.' },
      },
    },
  },
  {
    name: 'summarize_file',
    description: 'Count rows (and optionally sum a number column) per value of one column of a CSV in this issue\'s folder; top N by count. '
      + 'split_lists: true counts each item of a "; " list (e.g. products) separately.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['file', 'group_by'],
      properties: {
        file: { type: 'string' }, group_by: { type: 'string' }, sum: { type: 'string' }, split_lists: { type: 'boolean' },
        top: { type: 'number' }, where_column: { type: 'string' }, where_equals: { type: 'string' },
      },
    },
  },
];

/** Rajath's own Data sources (the Data page) for testing with real data: the source's environment decides what runs
 *  (prod: reads only, in a read-only database session; sandbox/local: writes too). Rows are NOT masked, 500-row cap,
 *  10 s timeout, every query logged in the source's history. Sources are addressed by ref or name. */
export const DATA_TOOLS = [
  {
    name: 'data_sources',
    description: 'List the user\'s own data sources from Workstation\'s Data page (their databases, their credentials): ref, name, type, env, database. '
      + 'Separate from KwikScout\'s kwik-db (use KwikScout for filtered/masked investigation data; these are for testing with real rows).',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'data_tables',
    description: 'Tables (or collections / key families) in one of the user\'s data sources, with row estimates.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['source'], properties: { source: { type: 'string', description: 'Source ref or name (data_sources).' } } },
  },
  {
    name: 'data_describe',
    description: 'Columns and types of one table in one of the user\'s data sources.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['source', 'table'], properties: { source: { type: 'string', description: 'Source ref or name.' }, table: { type: 'string' } } },
  },
  {
    name: 'data_indexes',
    description: 'Indexes of one table (Postgres, MySQL, SQLite; ClickHouse sorting/primary key and skip indexes) plus a row estimate. '
      + 'Check them before querying a big table so the filter uses an index — queries time out after 10 s.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['source', 'table'], properties: { source: { type: 'string', description: 'Source ref or name.' }, table: { type: 'string', description: 'table or schema.table' } } },
  },
  {
    name: 'data_query',
    description: 'Run ONE statement (SQL, Redis command, or a Mongo JSON query) on one of the user\'s data sources. What may run follows the '
      + 'source\'s environment: prod = reads only; sandbox/local = writes too (they run straight away — be deliberate). One statement per '
      + 'call, 10 s timeout, at most 500 rows back, not masked. Logged in the source\'s query history.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['source', 'query'], properties: { source: { type: 'string', description: 'Source ref or name.' }, query: { type: 'string' } } },
  },
];

/** Rajath's notes (the Notes page): search and read freely; write only when he asks for it in this conversation. */
export const NOTES_TOOLS = [
  {
    name: 'notes_search',
    description: 'Search the user\'s own notes (the Notes page: plain Markdown files). Empty query = most recently edited first. Returns name, title, updated_at and a snippet.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string' } } },
  },
  {
    name: 'notes_read',
    description: 'Read one of the user\'s notes by name (from notes_search).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string' } } },
  },
  {
    name: 'notes_write',
    description: 'Write one of the user\'s notes. ONLY when they asked you to write or update a note in this conversation; never on your own. '
      + 'Without name: a new note. With name: replaces that note\'s whole text (read it first). The first line is the title.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['text'], properties: { name: { type: 'string' }, text: { type: 'string' } } },
  },
];

/** The shared memory every session reads and writes (server/brain.ts). */
export const BRAIN_TOOLS = [
  {
    name: 'brain_search',
    description: 'Search the shared memory every Workstation session writes to: facts about systems, merchants, teams and how the user works, each with its source and date. Search it at the start of a task (the service, merchant, ticket area) before digging.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', description: 'Words to match; empty = newest facts.' } } },
  },
  {
    name: 'brain_write',
    description: 'Save one fact worth knowing in a later session: what is true about a system, service, merchant setup, migration state, ownership or where data lives (how to work belongs in a skill, not here). One fact per call, checked, in plain words, dated when it is a state ("as of 21 Dec"); no customer PII or secrets (it is redacted anyway). source = where it is shown (ticket key, PR URL, file:line, table + query, or "<user> said"). topic = one Atlas topic id (atlas_find lists them), or "general" when every session should know it; when no topic fits, name a new one (lowercase-hyphenated) and the nightly Scribe settles it. replaces = the id of a fact from brain_search this one corrects.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['text', 'source', 'topic'], properties: { text: { type: 'string' }, source: { type: 'string' }, topic: { type: 'string' }, replaces: { type: 'integer' } } },
  },
];

/** Atlas (server/atlas.ts): what Workstation knows, proposals to reorganise it, and saved keys used in one command. */
export const ATLAS_TOOLS = [
  {
    name: 'atlas_find',
    description: 'Search Atlas, the map of everything Workstation knows: the user\'s rules, skills, memories, brain facts, notes, data sources, MCP servers, workflows and keys (names only). Use it before digging to find the skill, memory or source that already covers your task; a topic id (e.g. ellora) also matches items tied to that topic.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string' } } },
  },
  {
    name: 'atlas_item',
    description: 'One Atlas item by id (from atlas_find), with its file\'s text when it is a markdown file. Never returns a key\'s value.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
  },
  {
    name: 'atlas_propose',
    description: 'Propose one change to how knowledge is organised. A change to a CLAUDE.md or skill waits on the Atlas page for the user to Accept; anything else applies at once (files written and committed; Undo takes it back out). '
      + 'Either link = {item, topic} (tie an item to a topic), or writes = [{path, text}] (each file\'s whole new text) and/or removes = [path] — only .md files under ~/.claude, the team plugin or the notes folder. '
      + 'title = one line; why = one line (for a change that waits: exactly what the user should check, and why); conf = 0–100 how sure you are; topic = the topic id it belongs to. Read a file before you rewrite it.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: {
      title: { type: 'string' }, why: { type: 'string' }, conf: { type: 'integer' }, topic: { type: 'string' },
      link: { type: 'object', additionalProperties: false, required: ['item', 'topic'], properties: { item: { type: 'string' }, topic: { type: 'string' } } },
      writes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'text'], properties: { path: { type: 'string' }, text: { type: 'string' } } } },
      removes: { type: 'array', items: { type: 'string' } } } },
  },
  {
    name: 'secret_run',
    description: 'Run one shell command with a saved key (a data source password or a key saved on Atlas; names from atlas_find, area keys) in its environment as $WS_SECRET. The user approves each call with one keypress. '
      + 'The value never appears in the transcript: reference $WS_SECRET in the command (e.g. PGPASSWORD="$WS_SECRET" psql …), never echo it. Output is returned with the value masked. Runs in this session\'s folder, 2 min timeout.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['key', 'command'], properties: { key: { type: 'string' }, command: { type: 'string' } } },
  },
];

/** issue:<issue id> for issue sessions, session:<terminal id> for every other session. */
export type Owner = { type: 'issue' | 'session'; id: number };

const FEEDBACK_TOOL = {
  name: 'console_feedback',
  description: 'File a problem with Workstation itself (a missing capability, a bug, something that got in the way) for the Maintainer. Not for investigation findings.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string' }, detail: { type: 'string' } } },
};

const CONSOLE_ISSUES_TOOL = {
  name: 'console_issues',
  description: 'Workstation\'s issue list (not Jira search): id, source key, title, state, note, incident (parent id), whether a reply '
    + 'card is waiting, the issue\'s own session, and `findings` — what that session found (summary, cause, verdict). Match causes on '
    + 'findings, not titles: a ticket titled "Discount 500" can be the same outage. Open issues by default; all: true includes done ones, with their findings only when `match` (text in the key, title, merchant or findings) narrows the list. '
    + 'Use the id as `issue` in propose_reply / set_status to settle an issue from this session (one cause behind several issues).',
  inputSchema: { type: 'object', additionalProperties: false, properties: { all: { type: 'boolean' }, match: { type: 'string' } } },
};

export const ISSUE_TOOLS = [
  {
    name: 'propose_reply',
    description: PROPOSE_REPLY_HELP,
    inputSchema: {
      type: 'object', required: ['summary', 'cause', 'impact', 'evidence', 'verdict', 'recommended_action', 'draft'],
      properties: {
        issue: { type: 'integer', description: 'The console issue this reply is for (console_issues). Leave out for this session\'s own item. Its own session is told you took it over.' },
        title: { type: 'string' }, is_alert: { type: 'boolean' }, summary: { type: 'string' }, cause: { type: 'string' }, impact: { type: 'string' },
        evidence: { type: 'array', items: { type: 'object', properties: { src: { type: 'string' }, text: { type: 'string' } }, required: ['src', 'text'] } },
        signal_recovered: { type: ['boolean', 'null'], description: 'true/false only for an alert with a live metric; null otherwise' },
        action_note: { type: 'string' },
        verdict: { type: 'string', enum: ['not_an_issue', 'bug', 'needs_info', 'not_ours', 'needs_human'] },
        recommended_action: { type: 'string', enum: ['close_alert', 'reply_and_close_sr', 'reply_thread', 'redirect', 'wait', 'escalate'] },
        owner_if_not_ours: { type: ['string', 'null'] },
        blocker: { type: ['object', 'null'], description: 'Required with recommended_action "wait", and only real blockers: fix_in_review (our PR open/deploying), needs_you (the user\'s decision or action — say which), tool_down (a needed system is unreachable now), awaiting_answer (we already asked on the ticket). Someone else being assigned or working on it is not one.', required: ['kind', 'detail'], additionalProperties: false, properties: { kind: { type: 'string', enum: ['fix_in_review', 'needs_you', 'tool_down', 'awaiting_answer'] }, detail: { type: 'string' } } },
        jira_after: { type: ['object', 'null'], description: 'A Jira reply that does NOT close (reply_thread, redirect, escalate, wait) — what the card does after the comment: assign_to = the person\'s Jira display name; move_to = the statuses to walk through, by name, ending at the target (e.g. ["TO DO","In Progress","Code Review"]). The console looks the person up, makes the moves and reads both back. Leave out when the ticket stays as it is (the card then says "comment only"). Moving to another project is not automated: say so in action_note.', properties: { assign_to: { type: 'string' }, move_to: { type: 'array', items: { type: 'string' } } } },
        resolution: { type: ['string', 'null'], enum: ['third_party', 'not_an_issue', null], description: '"third_party" (close_alert) = closed as a third-party issue (a partner failed). "not_an_issue" (close_alert or reply_and_close_sr) = closed as not an issue: a bug that is working as designed (reply_and_close_sr alone closes a service request as done). The team plugin maps each to its Jira transition and resolution. Omit otherwise.' },
        draft: {
          type: ['object', 'null'],
          properties: {
            channel: { type: 'string', enum: ['jira', 'slack', 'github'] }, target: { type: 'string' }, text: { type: 'string' },
            attachments: { type: 'array', items: { type: 'string' } }, unverified: { type: 'array', items: { type: 'string' } },
          },
        },
        chart: { type: ['object', 'null'] },
        trace: { type: 'array', items: { type: 'object', properties: { step: { type: 'string' }, took: { type: 'string' } } } },
      },
    },
  },
  {
    name: 'set_status',
    description: 'A status change only. Findings always go through propose_reply first (for waiting: recommended_action "wait", draft = the reply for when it clears) — the user reads the page, not the terminal. Tell the console where an item stands when there is no reply to approve: "waiting" (on a signal, a fix, another team), "not_ours" (belongs to another team — say which), "done" (nothing more to do), or for an incident member "joined" (it needs no answer of its own; the incident\'s reply covers it). One line why. `issue` = the console issue it is for (console_issues; leave out for this session\'s own item).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['state', 'note'], properties: { issue: { type: 'integer' }, state: { type: 'string', enum: ['waiting', 'not_ours', 'done', 'joined'] }, note: { type: 'string' }, blocker: { type: 'string', enum: ['fix_in_review', 'needs_you', 'tool_down', 'awaiting_answer'], description: 'Required for "waiting": the real blocker. Someone else owning the ticket is not one.' }, incident: { type: 'integer', description: 'With "joined": the earlier console issue (console_issues id) this one repeats — it becomes that incident\'s member, e.g. the same alert again on another day.' } } },
  },
  {
    name: 'report_prs',
    description: 'Give the console the fix pull request URL(s) this session opened for its issue. They open in the user\'s browser and show (state + CI) on the issue page; the issue waits on the review and closes when they merge.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['prs'], properties: { prs: { type: 'array', items: { type: 'string' } }, note: { type: 'string' } } },
  },
  {
    name: 'report_page',
    description: 'Give the console a design or review page (e.g. a published artifact) you made for this work. It shows next to this session\'s PRs on the PRs & reviews page (My PRs).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['url', 'title'], properties: { url: { type: 'string' }, title: { type: 'string' } } },
  },
  {
    name: 'report_test',
    description: 'After a Test run (the console typed it): each step\'s result in order (e.g. branch, deploy, host, order, logs), plus absolute paths of the report, the GIF and the screenshots you saved. The session page shows it as a strip with GIF / Report / Attach to ticket / Retest.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['steps'], properties: {
      steps: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'ok'], properties: { name: { type: 'string' }, ok: { type: 'boolean' }, note: { type: 'string' } } } },
      report: { type: 'string' }, gif: { type: 'string' }, screenshots: { type: 'array', items: { type: 'string' } } } },
  },
  CONSOLE_ISSUES_TOOL,
  FEEDBACK_TOOL,
  ...REPORT_TOOLS,
  ...DATA_TOOLS,
  ...NOTES_TOOLS,
  ...BRAIN_TOOLS,
  ...ATLAS_TOOLS,
];

/** propose_reply / set_status for a session that isn't an issue's: `issue` is required. */
const forIssue = (t: (typeof ISSUE_TOOLS)[number]) => ({
  ...t,
  description: `${t.description} This session has NO console issue of its own (its working folder's name is not an issue id): \`issue\` (an open issue's id from console_issues) is required, and done issues are refused. Files in draft.attachments come from that issue's own folder (its workspace).`,
  inputSchema: { ...t.inputSchema, required: [...((t.inputSchema as { required?: string[] }).required ?? []), 'issue'] },
});

export const SESSION_TOOLS = [
  {
    name: 'report_prs',
    description: 'Give the console the pull request URL(s) this session opened. It opens new ones in the user\'s browser and shows their state and CI on the session page; the session stays open until the user finishes it. role: feature (this work\'s own PRs), release (a hotfix/release PR carrying it to prod) or others (someone else\'s PR you helped with); only feature and release PRs move the route.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['prs'], properties: { prs: { type: 'array', items: { type: 'string' } }, role: { type: 'string', enum: ['feature', 'release', 'others'] }, note: { type: 'string' } } },
  },
  {
    name: 'report_stage',
    description: 'Where this work stands on the team\'s route to prod, for the top of the session page. stage: a route station\'s name (e.g. UAT). tested: true once you checked it there (with absolute paths of the screenshots you saved). needs_you: a step only the user can do there right now (approve the UAT deploy in Jenkins, the storefront password, the login OTP), with link: the page to open; call it before you ask them, and again without needs_you once it moved on.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['stage'], properties: { stage: { type: 'string' }, tested: { type: 'boolean' }, note: { type: 'string' }, screenshots: { type: 'array', items: { type: 'string' } }, needs_you: { type: 'string' }, link: { type: 'string' } } },
  },
  {
    name: 'report_page',
    description: 'Give the console a design or review page (e.g. a published artifact) you made for this work. It shows next to this session\'s PRs on the PRs & reviews page (My PRs).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['url', 'title'], properties: { url: { type: 'string' }, title: { type: 'string' } } },
  },
  {
    name: 'report_test',
    description: 'After a Test run (the console typed it): each step\'s result in order (e.g. branch, deploy, host, order, logs), plus absolute paths of the report, the GIF and the screenshots you saved. The session page shows it as a strip with GIF / Report / Attach to ticket / Retest.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['steps'], properties: {
      steps: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'ok'], properties: { name: { type: 'string' }, ok: { type: 'boolean' }, note: { type: 'string' } } } },
      report: { type: 'string' }, gif: { type: 'string' }, screenshots: { type: 'array', items: { type: 'string' } } } },
  },
  {
    name: 'propose_review',
    description: 'Review sessions only: your review of one PR for the user to approve; call it once per PR of the ticket (each gets its own card). pr = that PR\'s URL (needed when the review covers several; another PR of the ticket gets a new card). verdict APPROVE / REQUEST_CHANGES / COMMENT; summary = the review body (1–3 sentences, their voice); findings = inline comments, each on a line of the PR diff\'s right side. The session page shows them as a card they tick, edits and posts; nothing reaches GitHub before that.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['verdict', 'summary', 'findings'], properties: {
      pr: { type: 'string' }, verdict: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] }, summary: { type: 'string' },
      findings: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path', 'line', 'body'], properties: {
        path: { type: 'string' }, line: { type: 'integer' }, severity: { type: 'string', enum: ['high', 'medium', 'low', 'nit'] }, body: { type: 'string' } } } },
      flow: { type: 'object', description: 'When the PR changes how a request or data moves between services: the flow today and with the PR, as arrows between lanes, so the user sees the difference at a glance. lanes = short lane ids (e.g. "browser", "core-api", "shopify"); today / new = the steps in order; on a new step, change = "added" or "changed"; on a today step the PR removes, change = "removed". what = one line on that step (file:line when useful).',
        additionalProperties: false, required: ['lanes', 'today', 'new'], properties: {
          lanes: { type: 'array', items: { type: 'string' } },
          today: { type: 'array', items: { type: 'object', required: ['from', 'to', 'label'], properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' }, what: { type: 'string' }, change: { type: 'string', enum: ['removed'] } } } },
          new: { type: 'array', items: { type: 'object', required: ['from', 'to', 'label'], properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' }, what: { type: 'string' }, change: { type: 'string', enum: ['added', 'changed'] } } } } } } } },
  },
  {
    name: 'set_title',
    description: 'Quick checks: give this session a short title (≤ 60 chars) from what is asked, e.g. "Slack · checkout not open on <merchant>". It shows in the sidebar.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string' } } },
  },
  CONSOLE_ISSUES_TOOL,
  ...ISSUE_TOOLS.filter((t) => t.name === 'propose_reply' || t.name === 'set_status').map(forIssue),
  FEEDBACK_TOOL,
  ...DATA_TOOLS,
  ...NOTES_TOOLS,
  ...BRAIN_TOOLS,
  ...ATLAS_TOOLS,
];

/** The PM agent's session only: what it reads and how it files proposals (Maintainer queue). */
export const PM_TOOLS = [
  {
    name: 'pm_signals',
    description: 'PM pass: the signals to read — open feedback reports, which Workstation pages the user opened (last 14 days), sessions by kind, earlier proposals and what they did with them.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'propose_improvement',
    description: 'PM pass: one improvement. needs_decision false (a bug, a mismatch, or settled by a rule): it goes straight to the Maintainer to build. true (a real judgement call): it waits in the queue for the user. '
      + 'title = the change in one line; detail = what to change, 1–3 sentences; evidence = what you saw (page, flow step, feedback #, numbers); impact 1–5.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['title', 'detail', 'evidence', 'impact', 'needs_decision'], properties: {
      title: { type: 'string' }, detail: { type: 'string' }, evidence: { type: 'string' }, impact: { type: 'integer', minimum: 1, maximum: 5 }, needs_decision: { type: 'boolean' } } },
  },
  {
    name: 'mark_done',
    description: 'PM pass: the pass is finished. One line on what you filed.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string' } } },
  },
];

export const toolsFor = (o: Owner, pm = false) => (o.type === 'issue' ? ISSUE_TOOLS : pm ? [...SESSION_TOOLS, ...PM_TOOLS] : SESSION_TOOLS);

const ok = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const err = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolOut = (text: string, isError = false) => ({ content: [{ type: 'text', text }], isError });

export type Backend = (tool: string, args: Json) => Promise<unknown>;

/** Tools as a list; `refresh` (set by main) swaps in the console server's current list. */
export type ToolList = { current: readonly { name: string }[] };

export function createHandler(owner: Owner, backend: Backend, list: ToolList = { current: toolsFor(owner) }): (msg: Json) => Promise<Json | null> {
  return async (msg) => {
    const tools = list.current;
    const { id, method } = msg;
    const params = (msg.params ?? {}) as Json;
    switch (method) {
      case 'initialize':
        return ok(id, {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
          capabilities: { tools: { listChanged: true } }, serverInfo: { name: CONSOLE_MCP, version: '3.0.0' },
          instructions: owner.type === 'issue'
            ? 'Workstation: propose_reply puts your reply on an approval card; set_status records where the issue stands.'
            : 'Workstation: report_prs shows your PRs on the session page; console_issues + propose_reply/set_status with `issue` settle console issues.',
        });
      case 'ping': return ok(id, {});
      case 'tools/list': return ok(id, { tools });
      case 'tools/call': {
        const name = String(params.name);
        if (!tools.some((t) => t.name === name)) return err(id, -32602, `Unknown tool: ${name}`);
        try {
          const r = await backend(name, (params.arguments ?? {}) as Json);
          return ok(id, toolOut(typeof r === 'string' ? r : JSON.stringify(r)));
        } catch (e) { return ok(id, toolOut((e as Error).message || 'failed', true)); }
      }
      default:
        if (id === undefined || id === null) return null;
        return err(id, -32601, `Method not found: ${String(method)}`);
    }
  };
}

type Fetch = (method: string, p: string, body?: unknown) => Promise<Json>;

/** The data tools, over the console's existing /api/data endpoints (agent ones for columns and queries). */
export async function dataTool(call: Fetch, tool: string, args: Json): Promise<unknown> {
  const list = async () => ((await call('GET', '/api/data/sources')).sources ?? []) as { ref: string; name: string; type: string; env: string; db: string | null; health?: { ok: boolean; at: string; error: string | null; last_ok_at: string | null } | null }[];
  // health: the last connection outcome — a source that "can't connect" fails fast; use another source meanwhile.
  if (tool === 'data_sources') return (await list()).map((s) => ({ source: s.ref, name: s.name, type: s.type, env: s.env, database: s.db, connection: !s.health ? 'not tried yet' : s.health.ok ? `ok (${s.health.at})` : `can't connect since ${s.health.at}: ${s.health.error}${s.health.last_ok_at ? ` (last worked ${s.health.last_ok_at})` : ''}` }));
  const want = typeof args.source === 'string' ? args.source.trim() : '';
  if (!want) throw new Error('Give source: a ref or name from data_sources.');
  const all = await list();
  const src = all.find((s) => s.ref === want) ?? all.find((s) => s.name.toLowerCase() === want.toLowerCase());
  if (!src) throw new Error(`No data source "${want}". Sources: ${all.map((s) => `${s.ref} (${s.name})`).join(', ') || 'none — the user adds them on the Data page'}.`);
  const base = encodeURIComponent(src.ref);
  if (tool === 'data_tables') return await call('GET', `/api/data/sources/${base}/tables`);
  if (tool === 'data_describe') {
    if (typeof args.table !== 'string' || !args.table) throw new Error('Give a table name.');
    return await call('GET', `/api/data/agent/${base}/columns?table=${encodeURIComponent(args.table)}`);
  }
  if (tool === 'data_indexes') {
    if (typeof args.table !== 'string' || !args.table) throw new Error('Give a table name.');
    return await call('GET', `/api/data/session/${base}/indexes?table=${encodeURIComponent(args.table)}`);
  }
  if (tool === 'data_query') {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('Give a query.');
    const r = await call('POST', `/api/data/session/${base}/query`, { query: args.query });
    return { source: src.name, env: src.env, columns: r.columns, rows: r.rows, rowCount: r.rowCount, truncated: r.truncated, affected: r.affected ?? null, ms: r.ms };
  }
  throw new Error(`Unknown tool: ${tool}`);
}

/** fetch to the console server; a network failure ("fetch failed": the server restarting, #46) says so in words. */
async function consoleFetch(url: string, init: RequestInit): Promise<Response> {
  try { return await fetch(url, init); } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    throw new Error(msg('data.consoleUnreachable', { error: [(e as Error).message, cause].filter(Boolean).join(': ') }));
  }
}

export function httpBackend(api: string, owner: Owner, token: string): Backend {
  const call: Fetch = async (method, p, body) => {
    const res = await consoleFetch(`${api}${p}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120_000),
    });
    const data = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
    return data;
  };
  return async (tool, args) => {
    if (DATA_TOOLS.some((t) => t.name === tool)) return dataTool(call, tool, args);
    const report = REPORT_TOOLS.some((t) => t.name === tool);
    const url = report ? `${api}/api/issues/${owner.id}/report-tools/${tool}` : `${api}/api/sessions/mcp/${owner.type}/${owner.id}/${tool}`;
    const res = await consoleFetch(url, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(args),
      signal: AbortSignal.timeout(300_000),
    });
    const data = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
    return data;
  };
}

/** Fetches the server's tool list for this owner; true when it differs from `list` (which it then replaces). */
export async function refreshTools(api: string, owner: Owner, token: string, list: ToolList): Promise<boolean> {
  try {
    const res = await fetch(`${api}/api/sessions/mcp-tools/${owner.type}/${owner.id}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return false;
    const next = ((await res.json()) as { tools?: { name: string }[] }).tools;
    if (!Array.isArray(next) || !next.length || JSON.stringify(next) === JSON.stringify(list.current)) return false;
    list.current = next;
    return true;
  } catch { return false; }
}

/** The --mcp-config JSON for one owner's session. No secrets: the server reads the token from the data dir. */
export function sessionMcpConfig(o: { port: number; dataDir: string; owner: Owner }): string {
  const tsx = pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs')).href;
  return JSON.stringify({
    mcpServers: {
      [CONSOLE_MCP]: {
        type: 'stdio', command: process.execPath,
        args: ['--no-warnings', '--experimental-sqlite', '--import', tsx, path.join(import.meta.dirname, 'mcp.ts')],
        env: { ONCALL_API: `http://127.0.0.1:${o.port}`, ONCALL_DATA_DIR: o.dataDir, ONCALL_OWNER: `${o.owner.type}:${o.owner.id}` },
      },
    },
  }, null, 2);
}

async function main(): Promise<void> {
  const api = process.env.ONCALL_API ?? '';
  const dir = process.env.ONCALL_DATA_DIR ?? '';
  const m = /^(issue|session):(\d+)$/.exec(process.env.ONCALL_OWNER ?? '');
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(api) || !dir || !m) { process.stderr.write(`${CONSOLE_MCP}: missing env\n`); process.exit(2); }
  const owner: Owner = { type: m[1] as Owner['type'], id: Number(m[2]) };
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
  const list: ToolList = { current: toolsFor(owner) };
  await refreshTools(api, owner, token, list); // the server's list from the start (the PM session has more tools)
  const handle = createHandler(owner, httpBackend(api, owner, token), list);
  // Every minute: if the console server (restarted with new code) lists different tools, use its list and tell Claude
  // Code to re-list (#32: new tools needed a manual /mcp reconnect, and the session said they didn't exist).
  const timer = setInterval(() => { void refreshTools(api, owner, token, list).then((changed) => {
    if (changed) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n');
  }); }, 60_000);
  timer.unref();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { process.stdout.write(JSON.stringify(err(null, -32700, 'Parse error')) + '\n'); return; }
    void handle(msg).then((res) => { if (res) process.stdout.write(JSON.stringify(res) + '\n'); });
  });
  rl.on('close', () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
