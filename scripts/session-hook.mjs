#!/usr/bin/env node
// Claude Code hook for console sessions (issues and the Sessions page). Wired by data/sessions/settings.json.
//
// PreToolUse: everything runs, except
//   - "ask": actions in the user's name (Jira/Confluence/Slack writes, gh merge/close/comment/review) get Claude Code's
//     normal one-keypress "Do you want to proceed?" prompt — answerable in the terminal or from the console page.
//     A plain git push and gh pr create/edit/ready just run;
//   - "deny": a handful of things that are never right (force-push/delete of main/master/releases, any push from
//     ~/oncall-console, rm -rf of / or ~, gh repo delete). Claude reads the reason and works around it.
// Every event is also reported to the console (fire and forget, 1.5s cap) so the page updates live.
// If the console is down nothing breaks: gated actions still ask, everything else runs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HOME = os.homedir();

const ATL = 'mcp__claude_ai_Atlassian__';
const SLACK = 'mcp__claude_ai_Slack__';
export const ASK_TOOLS = new Set([
  // Issue links, worklogs and reactions run without asking: small, visible and undone in a click (#131, 21 Dec).
  ...['addCommentToJiraIssue', 'editJiraIssue', 'transitionJiraIssue', 'createJiraIssue',
    'createConfluencePage', 'updateConfluencePage', 'createConfluenceFooterComment', 'createConfluenceInlineComment',
    'createCompassComponent', 'createCompassComponentRelationship', 'createCompassCustomFieldDefinition'].map((t) => ATL + t),
  ...['slack_send_message', 'slack_schedule_message', 'slack_create_canvas', 'slack_update_canvas', 'slack_create_conversation',
    'slack_add_list_record', 'slack_update_list_record', 'slack_add_list_comment', 'slack_update_list_comment', 'slack_create_list',
    'slack_update_list', 'slack_complete_file_upload'].map((t) => SLACK + t),
  'mcp__workstation__secret_run', // a saved key goes into one command: one keypress each time
]);

/** The PreToolUse matcher: only these tools start this script (everything else never pays for a node start). */
export const GATE_MATCHER = 'Bash|mcp__claude_ai_Atlassian__.*|mcp__claude_ai_Slack__.*|mcp__workstation__secret_run|AskUserQuestion';

// Workstation's own repo: where this hook lives (a folder copy works too).
const CONSOLE_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The checked-out branch of a folder ('' when unknown). */
const currentBranch = (dir) => { try { return execFileSync('git', ['-C', dir || '.', 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 3000 }).trim(); } catch { return ''; } };
const PROTECTED = /(^|[\s:/+])(main|master|releases\/[\w.-]+)(\s|$)/;

/** One shell command → its separate commands (split on ; && || | and newlines; good enough for gating). */
function parts(cmd) {
  return cmd.split(/\n|;|&&|\|\||\|/).map((s) => s.trim()).filter(Boolean);
}

/**
 * @returns {{ decision: 'allow' } | { decision: 'ask' | 'deny', reason: string }}
 */
export function classify(toolName, input, cwd = '', pm = false) {
  const c = classifyAll(toolName, input, cwd);
  if (!pm) return c;
  // The PM agent's session never acts in his name: what would ask is denied, and so is any write to the console's API.
  if (c.decision === 'ask') return { decision: 'deny', reason: `the PM agent never acts in the user's name (${c.reason})` };
  const cmd = toolName === 'Bash' ? String((input && input.command) || '') : '';
  if (/(127\.0\.0\.1|localhost):\d+\/api\//.test(cmd) && /(-X\s*['"]?(POST|PUT|PATCH|DELETE)|\s(-d|--data[\w-]*|-F|--form)\s)/i.test(` ${cmd} `)) {
    return { decision: 'deny', reason: 'the PM agent only reads the console' };
  }
  return c;
}

/** A PM pass's session (marker written by the console, server/pm.ts). */
export const isPmSession = (dataDir, terminal) => !!dataDir && !!terminal && fs.existsSync(path.join(dataDir, 'sessions', 'pm', String(terminal)));

function classifyAll(toolName, input, cwd) {
  if (toolName === 'mcp__workstation__secret_run') return { decision: 'ask', reason: `use the saved key "${String((input && input.key) || '')}" in: ${String((input && input.command) || '').slice(0, 200)}` };
  if (ASK_TOOLS.has(toolName)) return { decision: 'ask', reason: `${toolName.split('__').pop()} acts in the user's name` };
  if (toolName !== 'Bash') return { decision: 'allow' };
  const cmd = String((input && input.command) || '');
  const inConsoleRepo = (dir) => {
    const d = dir ? path.resolve(dir) : '';
    return d === CONSOLE_REPO || d.startsWith(CONSOLE_REPO + path.sep);
  };
  let ask = null;
  for (const p of parts(cmd)) {
    if (/\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r)\s+("?)(\/|~|\$HOME)\2(\/?\*?)?(\s|$)/.test(p)) {
      return { decision: 'deny', reason: 'rm -rf of / or your home folder is never allowed' };
    }
    if (/\bgh\s+repo\s+delete\b/.test(p)) return { decision: 'deny', reason: 'gh repo delete is never allowed' };
    if (/\bgit\b.*\bpush\b/.test(p)) {
      const force = /\s(--force(-with-lease)?|-f|--delete|-d)(\s|=|$)/.test(` ${p} `) || /\s\+\S/.test(p) || /\s:\S/.test(p);
      if (force && PROTECTED.test(p)) return { decision: 'deny', reason: 'force-push or delete of main/master/releases is never allowed' };
      const cdTo = (cmd.match(/\bcd\s+("?)([^\s;&|"]+)\1/) || [])[2];
      const dir = cdTo ? path.resolve(cwd || HOME, cdTo.replace(/^~(?=\/|$)/, HOME)) : cwd;
      // Workstation's own repo: your branch (u/<login>) pushes freely; main belongs to its owner, so it asks (UPDATE.md).
      if (inConsoleRepo(dir) && (PROTECTED.test(p) || PROTECTED.test(` ${currentBranch(dir)}`))) ask = ask || 'pushes Workstation main: only its owner does that';
      // A plain branch push runs without asking (30 Nov, Rajath: "it's not needed to create PRs"); a force-push asks.
      if (force) ask = ask || 'force-push rewrites a branch';
    }
    // Opening or editing a PR runs; merging, closing, commenting and reviewing still ask.
    if (/\bgh\s+pr\s+(merge|close|comment|review|reopen|lock)\b/.test(p)) ask = ask || 'gh writes to GitHub in your name';
    if (/\bgh\s+issue\s+(create|close|comment|edit|reopen|lock)\b/.test(p)) ask = ask || 'gh writes to GitHub in your name';
    if (/\bgh\s+release\s+(create|delete|edit|upload)\b/.test(p)) ask = ask || 'gh release writes to GitHub';
    // gh api: an explicit write method asks; fields (-f/-F/--input) make it a POST unless the method is GET.
    if (/\bgh\s+api\b/.test(p)) {
      const method = p.match(/(?:-X|--method)[\s=]*['"]?([A-Za-z]+)/);
      const write = method ? !/^(GET|HEAD)$/i.test(method[1]) : /\s(-f|-F|--field|--raw-field|--input)\s/.test(` ${p} `);
      if (write) ask = ask || 'gh api write';
    }
  }
  return ask ? { decision: 'ask', reason: ask } : { decision: 'allow' };
}

/** A single `gh pr comment … --body "<command> <colour>"` command, nothing else in it (the team's deploy command). */
export function isDeployComment(cmd, command = '/deploy') {
  const ps = parts(String(cmd || ''));
  const c = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return ps.length === 1 && new RegExp(`^gh\\s+pr\\s+comment\\s+[^;&|]*(--body|-b)\\s+(["']?)${c}\\s+[\\w-]+\\2\\s*$`).test(ps[0]);
}

/**
 * A Test click on the session page approves exactly one deploy comment: the console writes
 * <data>/sessions/grants/<terminal>-deploy ("<expiry ms>\n<deploy command>"); the first matching command spends it
 * (the file is removed), later ones ask.
 */
export function spendDeployGrant(dataDir, terminal, cmd, nowMs = Date.now()) {
  if (!dataDir || !terminal) return false;
  const f = path.join(dataDir, 'sessions', 'grants', `${terminal}-deploy`);
  let grant;
  try { grant = fs.readFileSync(f, 'utf8').split('\n'); } catch { return false; }
  const [until, command] = [Number(grant[0]), grant[1] || '/deploy'];
  if (!isDeployComment(cmd, command)) return false;
  fs.rmSync(f, { force: true });
  return until > nowMs;
}

/**
 * Follow-ups (#131, 21 Dec: a third of last week's asks): once you approved a write to a Slack conversation, Jira ticket or
 * Confluence page, the session's next 10 minutes of file uploads to that conversation, transitions/edits of that ticket and
 * updates of that page run without asking. New messages and comments still ask; everything still lands in Sent.
 */
const FOLLOW_UPS = new Set([SLACK + 'slack_complete_file_upload', ATL + 'transitionJiraIssue', ATL + 'editJiraIssue', ATL + 'updateConfluencePage']);
const FOLLOW_MS = 10 * 60_000;
/** The conversation / ticket / page a gated write goes to, or null. */
export function writeTarget(toolName, input) {
  const i = input || {};
  if (toolName.startsWith(SLACK)) return i.channel_id ? `slack:${i.channel_id}` : null;
  if (/Confluence/.test(toolName)) return i.pageId ? `page:${i.pageId}` : null;
  if (toolName.startsWith(ATL)) return i.issueIdOrKey ? `jira:${String(i.issueIdOrKey).toUpperCase()}` : null;
  return null;
}
const followFile = (dataDir, terminal, target) => path.join(dataDir, 'sessions', 'grants', `${terminal}-follow-${target.replace(/[^\w.-]/g, '_')}`);
/** PostToolUse of an approved write: its target's follow-ups run for the next 10 minutes. */
export function grantFollowUps(dataDir, terminal, toolName, input, nowMs = Date.now()) {
  const target = dataDir && terminal ? writeTarget(toolName, input) : null;
  if (!target) return;
  fs.mkdirSync(path.join(dataDir, 'sessions', 'grants'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(followFile(dataDir, terminal, target), String(nowMs + FOLLOW_MS), { mode: 0o600 });
}
export function isFollowUp(dataDir, terminal, toolName, input, nowMs = Date.now()) {
  const target = dataDir && terminal && FOLLOW_UPS.has(toolName) ? writeTarget(toolName, input) : null;
  if (!target) return false;
  try { return Number(fs.readFileSync(followFile(dataDir, terminal, target), 'utf8')) > nowMs; } catch { return false; }
}

async function report(body) {
  const port = process.env.OC_PORT;
  const dir = process.env.OC_DATA_DIR;
  if (!port || !dir) return;
  let token;
  try { token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim(); } catch { return; }
  try {
    await fetch(`http://127.0.0.1:${port}/api/sessions/hook`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(1500),
    });
  } catch { /* console down: never block Claude */ }
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let ev = {};
  try { ev = JSON.parse(raw); } catch { process.exit(0); }
  const terminal = Number(process.env.OC_TERMINAL) || null;
  const base = { terminal, event: ev.hook_event_name, session_id: ev.session_id || null };
  if (ev.hook_event_name === 'PreToolUse') {
    // A question dialog runs as usual; the page shows its options and answers it (Allow/Deny don't apply).
    if (ev.tool_name === 'AskUserQuestion') { await report({ ...base, tool_name: ev.tool_name, tool_input: ev.tool_input, decision: 'question', reason: '' }); process.exit(0); }
    const c = classify(ev.tool_name, ev.tool_input, ev.cwd, isPmSession(process.env.OC_DATA_DIR, terminal));
    if (c.decision === 'allow') process.exit(0);
    if (c.decision === 'ask' && ev.tool_name === 'Bash' && spendDeployGrant(process.env.OC_DATA_DIR, terminal, ev.tool_input?.command)) process.exit(0);
    if (c.decision === 'ask' && isFollowUp(process.env.OC_DATA_DIR, terminal, ev.tool_name, ev.tool_input)) process.exit(0);
    await report({ ...base, tool_name: ev.tool_name, tool_input: ev.tool_input, decision: c.decision, reason: c.reason });
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: c.decision, permissionDecisionReason: `Console: ${c.reason}` } }));
    process.exit(0);
  }
  // A gated write in your name ran, so you approved it: the session page lists it under Sent (21 Dec).
  if (ev.hook_event_name === 'PostToolUse') {
    const c = ev.tool_name === 'AskUserQuestion' || ev.tool_name === 'mcp__workstation__secret_run' ? null : classify(ev.tool_name, ev.tool_input, ev.cwd, false);
    if (c?.decision === 'ask') {
      grantFollowUps(process.env.OC_DATA_DIR, terminal, ev.tool_name, ev.tool_input);
      await report({ ...base, tool_name: ev.tool_name, tool_input: ev.tool_input });
    }
    process.exit(0);
  }
  await report({ ...base, message: typeof ev.message === 'string' ? ev.message.slice(0, 500) : null, notification_type: ev.notification_type || null });
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
