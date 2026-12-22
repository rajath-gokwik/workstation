// Approvals and the narrow action executor. Dry-run by default (config executor.live = false).
import crypto from 'node:crypto';
import type { InvestigationResult, JiraAfter } from './contract.ts';
import { bus } from './events.ts';
import { executorStepPrompt } from './prompts.ts';
import { agentRun, type Ctx } from './runs.ts';
import { type ApprovalRow, type IssueRow } from './store.ts';
import { channel, me, team } from './team.ts';
import { executorFlags } from './toolPolicy.ts';
import { EDIT_ACTION, executeEdit } from './commentEdit.ts';
import { ATTACH_MAX_BYTES, attachViaChrome, digestFiles, type AttachFile } from './jiraAttach.ts';
import { issueFolder } from './reports.ts';
import { msg } from './messages.ts';
import { ghSteps, githubPasses, isGhAction, readBackGithub, runGhStep, type GhAction } from './github.ts';

export const ATL = 'mcp__claude_ai_Atlassian__';
/** The team's Jira site (cloudId for the Atlassian connector). */
export const cloud = (): string => team().jira.site;
/** The step that assigns the ticket to the user before a closing reply. */
const SELF_ASSIGN = 'Assign to me';

export type Action = 'jira_comment' | 'jira_comment_close_alert' | 'jira_comment_close_third_party' | 'jira_comment_close_not_an_issue' | 'jira_comment_close_sr' | 'slack_reply' | GhAction;
type JiraAction = Exclude<Action, 'slack_reply' | GhAction>;

/** `after`: a non-closing Jira reply's assign / status moves (jira_after), bound into the approval hash. */
export interface PlannedAction { action: Action; target: string; label: string; note: string; after?: JiraAfter }

/** What a non-closing Jira card does after the comment, in words (#58: the card must say what approving does). */
export function afterNote(r: InvestigationResult): string {
  const a = r.jira_after;
  const parts = [...(a?.assign_to ? [`assign to ${a.assign_to}`] : []), ...(a?.move_to?.length ? [`move to ${a.move_to.at(-1)}`] : [])];
  if (parts.length) return `, then ${parts.join(' and ')}`;
  return r.recommended_action === 'redirect'
    ? ' only — the ticket stays on this board with its assignee (a move to another project is yours, in Jira)'
    : ' only — assignee and status stay as they are';
}

export interface Step {
  what: string; tool: string; input: Record<string, unknown>;
  /**
   * A move by transition NAME instead of a fixed id: at run time the executor reads the ticket's offered transitions,
   * takes the furthest name on this path that Jira offers, and repeats until the last one is done. Ids drift between
   * workflows and a ticket may already be part-way (e.g. In Development), so a fixed chain fails.
   */
  route?: string[];
}

/** "Not an Issue (Leading Indicators)": the team's last transition for this close and its resolution. */
const closeNote = (action: string): string => {
  const c = team().jira.closes[action];
  return c ? `${c.path.at(-1)} (resolution ${c.resolution.name})` : action;
};

/** What approving this issue's draft would do, or null when there's nothing executable (copy only). */
export function plannedAction(issue: IssueRow, r: InvestigationResult | null): PlannedAction | null {
  if (!r?.draft) return null;
  if (r.draft.channel === 'jira') {
    const key = issue.source === 'jira' ? issue.external_id : r.draft.target.match(new RegExp(`${team().jira.project}-\\d+`))?.[0];
    if (!key) return null;
    if (r.recommended_action === 'close_alert' && r.resolution === 'third_party') return { action: 'jira_comment_close_third_party', target: key, label: 'Approve and close', note: `Comment on ${key}, then close as ${closeNote('jira_comment_close_third_party')}` };
    // A Production Bug answered as working-as-designed: its workflow has no Complete from TO DO (CHECKOUT-30657, 2 Dec).
    if ((r.recommended_action === 'close_alert' || r.recommended_action === 'reply_and_close_sr') && r.resolution === 'not_an_issue') return { action: 'jira_comment_close_not_an_issue', target: key, label: 'Approve and close', note: `Comment on ${key}, then close as ${closeNote('jira_comment_close_not_an_issue')}` };
    if (r.recommended_action === 'close_alert') return { action: 'jira_comment_close_alert', target: key, label: 'Approve and close', note: `Comment on ${key}, then close as ${closeNote('jira_comment_close_alert')}` };
    if (r.recommended_action === 'reply_and_close_sr') return { action: 'jira_comment_close_sr', target: key, label: 'Approve, comment and close', note: `Comment on ${key}, then close as ${closeNote('jira_comment_close_sr')}` };
    const after = r.jira_after ?? undefined;
    return { action: 'jira_comment', target: key, label: after ? 'Approve, comment and update' : 'Approve and comment', note: `Comment on ${key}${afterNote(r)}`, ...(after ? { after } : {}) };
  }
  if (r.draft.channel === 'github' || issue.source === 'github') {
    // A GitHub issue is answered on GitHub (a draft for another channel has nowhere to go from here: copy only).
    if (issue.source !== 'github' || r.draft.channel !== 'github') return null;
    const key = issue.external_id;
    if (r.recommended_action === 'close_alert' || r.recommended_action === 'reply_and_close_sr') {
      const notPlanned = r.verdict === 'not_an_issue' || r.verdict === 'not_ours';
      return notPlanned
        ? { action: 'github_comment_close_not_planned', target: key, label: 'Approve and close', note: `Comment on ${key}, then close it as not planned` }
        : { action: 'github_comment_close', target: key, label: 'Approve and close', note: `Comment on ${key}, then close it as completed` };
    }
    return { action: 'github_comment', target: key, label: 'Approve and comment', note: `Comment on ${key} on GitHub` };
  }
  if (issue.source === 'jira') return null;
  return { action: 'slack_reply', target: `${channel(issue.source).id}:${issue.external_id}`, label: 'Approve and post', note: `Post in the ${channel(issue.source).name} thread as you, then read it back` };
}

/** Bound to the exact content; attached files by name, size and SHA-256 (left out when none, so older hashes still match). */
export function approvalHash(a: { issue_id: number; action: string; target: string; text: string; inv_version: number; attachments?: AttachFile[]; after?: JiraAfter }): string {
  const files = a.attachments?.length ? [a.attachments.map((f) => [f.name, f.size, f.sha256])] : [];
  const after = a.after ? [{ after: [a.after.assign_to ?? null, a.after.move_to ?? []] }] : [];
  return crypto.createHash('sha256').update(JSON.stringify([a.issue_id, a.action, a.target, a.text, a.inv_version, ...files, ...after])).digest('hex');
}

/** Jira tags in a draft, written `[~Display Name]`. */
const MENTION = /\[~([^\]\n]{1,60})\]/g;
export function mentionNames(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map((m) => m[1].trim()))];
}

/** The text as Jira shows it: `[~Name]` → `@Name`. */
const shownText = (text: string) => text.replace(MENTION, (_m, n: string) => `@${n.trim()}`);

/** URLs in a draft (trailing sentence punctuation is not part of the link). */
export function urlsIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s<>]+/g)].map((m) => m[0].replace(/[.,;:!?)\]'"]+$/, ''));
}

interface AdfNode { type: string; text?: string; attrs?: Record<string, string>; content?: AdfNode[]; marks?: { type: string; attrs?: Record<string, string> }[] }
/** Plain text with every URL as a real link (a bare URL in ADF is NOT a link: 5 Dec, every PR line posted unlinked). */
function linkedText(t: string): AdfNode[] {
  const out: AdfNode[] = [];
  let last = 0;
  for (const m of t.matchAll(/https?:\/\/[^\s<>]+/g)) {
    const url = m[0].replace(/[.,;:!?)\]'"]+$/, '');
    if (m.index! > last) out.push({ type: 'text', text: t.slice(last, m.index) });
    out.push({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] });
    last = m.index! + url.length;
  }
  if (last < t.length) out.push({ type: 'text', text: t.slice(last) });
  return out;
}

/**
 * The comment as Atlassian Document Format: paragraphs on blank lines, line breaks inside them, URLs as links, and
 * `[~Name]` as a real mention when `accounts` (lower-cased name as tagged → accountId) knows the person, else plain `@Name`.
 */
export function commentDoc(text: string, accounts: Record<string, string>): { type: 'doc'; version: 1; content: AdfNode[] } {
  const inline = (line: string): AdfNode[] => {
    const out: AdfNode[] = [];
    let last = 0;
    for (const m of line.matchAll(MENTION)) {
      if (m.index! > last) out.push(...linkedText(line.slice(last, m.index)));
      const name = m[1].trim();
      const id = accounts[name.toLowerCase()];
      out.push(id ? { type: 'mention', attrs: { id, text: `@${name}` } } : { type: 'text', text: `@${name}` });
      last = m.index! + m[0].length;
    }
    if (last < line.length) out.push(...linkedText(line.slice(last)));
    return out;
  };
  const paragraphs = text.trim().split(/\n\s*\n/).map((para) => ({
    type: 'paragraph',
    content: para.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...inline(line)]),
  }));
  return { type: 'doc', version: 1, content: paragraphs };
}

/** Text with tags or URLs goes as ADF so `[~Name]` is a real mention and URLs are links; anything else stays plain text. */
export function commentBody(text: string, accounts: Record<string, string>): Record<string, string> {
  return mentionNames(text).length || urlsIn(text).length ? { commentBody: JSON.stringify(commentDoc(text, accounts)), contentFormat: 'adf' } : { commentBody: text };
}


/** The exact tool calls for an approved action (jira.md order: assign → comment → transition → resolution). */
export function planSteps(action: Action, target: string, text: string, accounts: Record<string, string> = {}, after?: JiraAfter): Step[] {
  if (action === 'slack_reply') {
    const [channel, ts] = target.split(':');
    return [{ what: 'Post the reply in the thread', tool: SLACK_SEND, input: { channel_id: channel, thread_ts: ts, message: text } }];
  }
  const base = { cloudId: cloud(), issueIdOrKey: target };
  const assign: Step = { what: SELF_ASSIGN, tool: ATL + 'editJiraIssue', input: { ...base, fields: { assignee: { accountId: me().jiraAccountId } } } };
  const comment: Step = { what: 'Add the comment', tool: ATL + 'addCommentToJiraIssue', input: { ...base, ...commentBody(text, accounts) } };
  const move = (path: string[]): Step => ({ what: `Move to ${path.at(-1)}`, tool: ATL + 'transitionJiraIssue', input: { ...base, transition: { name: path.at(-1) } }, route: path });
  const resolution = (id: string, name: string): Step => ({ what: `Set resolution: ${name}`, tool: ATL + 'editJiraIssue', input: { ...base, fields: { resolution: { id } } } });
  if (action === 'jira_comment') {
    // jira_after: the person's accountId comes from `accounts` (looked up like a tag); unresolved = no assign step, and
    // execute() refuses to post at all in that case.
    const who = after?.assign_to ? accounts[after.assign_to.toLowerCase()] : undefined;
    return [
      comment,
      ...(who ? [{ what: `Assign to ${after!.assign_to}`, tool: ATL + 'editJiraIssue', input: { ...base, fields: { assignee: { accountId: who } } } }] : []),
      ...(after?.move_to?.length ? [move(after.move_to)] : []),
    ];
  }
  // Closing: the team's transition path and resolution for this action (team plugin, jira.closes).
  const close = team().jira.closes[action];
  if (!close) throw new ApprovalError(`The team plugin has no jira.closes entry for ${action}`);
  return [assign, comment, move(close.path), resolution(close.resolution.id, close.resolution.name)];
}

export class ApprovalError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export interface ApproveBody { action: string; target: string; text: string; inv_version: number; attachments?: string[] }

/** Records an approval bound to the exact content, then runs the executor. */
export function approve(ctx: Ctx, issueId: number, body: ApproveBody, opts: { run?: boolean } = {}): { approvalId: number } {
  const { store } = ctx;
  const issue = store.getIssue(issueId);
  if (!issue) throw new ApprovalError('issue not found', 404);
  if (issue.state !== 'ready') throw new ApprovalError(`issue is ${issue.state}, not ready`);
  if (body.inv_version !== issue.inv_version) throw new ApprovalError('the investigation changed since you loaded it — reload and review again');
  const planned = plannedAction(issue, store.result(issue));
  if (!planned) throw new ApprovalError('nothing to execute for this issue — copy the text instead');
  if (body.action !== planned.action || body.target !== planned.target) throw new ApprovalError('action or target changed since you loaded it');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw new ApprovalError('empty reply text', 400);
  const names = [...new Set(body.attachments ?? [])];
  if (names.length && (planned.action === 'slack_reply' || isGhAction(planned.action))) throw new ApprovalError('files can only be attached to a Jira reply', 400);
  let files: AttachFile[] = [];
  try { files = digestFiles(issueFolder(ctx, issueId), names); } catch (e) { throw new ApprovalError((e as Error).message, 400); }
  if (files.reduce((n, f) => n + f.size, 0) > ATTACH_MAX_BYTES) throw new ApprovalError('attached files are over 10 MB in total', 400);

  const a = store.tx(() => {
    store.updateIssue(issueId, { draft_text: text });
    const row = store.insertApproval({
      issue_id: issueId, action: planned.action, target: planned.target, text, inv_version: issue.inv_version,
      hash: approvalHash({ issue_id: issueId, action: planned.action, target: planned.target, text, inv_version: issue.inv_version, attachments: files, after: planned.after }),
      dry_run: ctx.config.executor.live ? 0 : 1, attachments: files.length ? JSON.stringify(files) : null, draft: issue.draft_text,
    });
    return row;
  });
  store.transition(issueId, 'approved', ctx.config.executor.live ? 'Executing' : 'Approved (dry run)');
  bus.publish({ type: 'issue', id: issueId });
  if (opts.run !== false) void execute(ctx, a.id).catch((e) => ctx.log(`executor crashed: ${(e as Error).message}`));
  return { approvalId: a.id };
}

/** The items of an incident whose reply is ready to post: the root first, then members in arrival order. */
export function readyInIncident(ctx: Ctx, rootId: number): IssueRow[] {
  const root = ctx.store.getIssue(rootId);
  if (!root) return [];
  return [root, ...ctx.store.children(rootId)].filter((i) => i.state === 'ready' && i.draft_text && plannedAction(i, ctx.store.result(i)));
}

/**
 * Approve all: posts every ready reply in the incident, one after another, exactly as each card shows it (its current
 * text and the files the reply lists). Stops at the first item that doesn't end done, so nothing runs past a failure.
 * Each item still gets its own hash-bound approval and read-back.
 */
export function approveAll(ctx: Ctx, rootId: number): { items: number[] } {
  const items = readyInIncident(ctx, rootId);
  if (!items.length) throw new ApprovalError('nothing in this incident is ready to post');
  const approved: { issue: number; approval: number }[] = [];
  for (const i of items) {
    const planned = plannedAction(i, ctx.store.result(i))!;
    const want = ctx.store.result(i)?.draft?.attachments ?? [];
    const files = planned.action === 'slack_reply' || isGhAction(planned.action) ? [] : want.filter((n) => { try { digestFiles(issueFolder(ctx, i.id), [n]); return true; } catch { return false; } });
    approved.push({ issue: i.id, approval: approve(ctx, i.id, { action: planned.action, target: planned.target, text: i.draft_text!, inv_version: i.inv_version, attachments: files }, { run: false }).approvalId });
  }
  void (async () => {
    for (const [n, x] of approved.entries()) {
      await execute(ctx, x.approval);
      const status = ctx.store.getApproval(x.approval)?.status;
      if (status !== 'done' && status !== 'dry_run') {
        // Later items go back to ready (untouched): the user fixes the failed one first.
        for (const rest of approved.slice(n + 1)) {
          ctx.store.finishApproval(rest.approval, 'failed', { steps: [], verified: null, skipped: `stopped: #${x.issue} didn't finish` });
          try { ctx.store.transition(rest.issue, 'ready', `Not posted: #${x.issue} didn't finish first`); } catch { /* moved on */ }
          bus.publish({ type: 'issue', id: rest.issue });
        }
        return;
      }
    }
  })().catch((e) => ctx.log(`approve all crashed: ${(e as Error).message}`));
  return { items: approved.map((x) => x.issue) };
}

/** Executes an approval if, and only if, nothing changed since it was approved. */
export async function execute(ctx: Ctx, approvalId: number): Promise<void> {
  const { store } = ctx;
  if (store.getApproval(approvalId)?.action === EDIT_ACTION) return executeEdit(ctx, approvalId);
  const a = store.getApproval(approvalId);
  if (!a || !store.claimApproval(approvalId)) return;
  const issue = store.getIssue(a.issue_id)!;
  const planned = plannedAction(issue, store.result(issue));
  const dir = issueFolder(ctx, issue.id);
  const approvedFiles: AttachFile[] = a.attachments ? JSON.parse(a.attachments) : [];
  let files: AttachFile[] | null = null; // the files as they are on disk now
  try { files = digestFiles(dir, approvedFiles.map((f) => f.name)); } catch { files = null; }
  const nowHash = planned && issue.draft_text != null && files
    ? approvalHash({ issue_id: issue.id, action: planned.action, target: planned.target, text: issue.draft_text, inv_version: issue.inv_version, attachments: files, after: planned.after })
    : null;
  if (issue.state !== 'approved' || nowHash !== a.hash || !files) {
    store.finishApproval(approvalId, 'refused', { reason: files ? 'content changed since approval' : 'an attached file is gone' });
    if (issue.state === 'approved') store.transition(issue.id, 'ready', 'Approval refused: the reply, an attached file, the target or the investigation changed after approval. Review and approve again.');
    bus.publish({ type: 'issue', id: issue.id });
    return;
  }

  if (isGhAction(a.action)) return executeGithub(ctx, a, issue.id, a.action, new Set());

  const after = a.action === 'jira_comment' ? planned?.after : undefined;
  let steps = planSteps(a.action as Action, a.target, a.text, {}, after);
  const attachWhat = `Attach ${files.map((f) => f.name).join(', ')}`;
  if (!ctx.config.executor.live) {
    store.finishApproval(approvalId, 'dry_run', { steps, ...(files.length ? { attachments: files } : {}) });
    const lines = [...(files.length ? [`${attachWhat} (Claude in Chrome)`] : []), ...steps.map((s) => `${s.what} (${s.tool.split('__').pop()})`)];
    store.addMessage('issue', issue.id, 'system',
      `Dry run — nothing was posted. Would have done:\n${lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}`);
    bus.publish({ type: 'issue', id: issue.id });
    return;
  }

  // Live path: one narrow run per step with exactly one tool allowed; the run must make exactly that
  // call with exactly that input. Completion is judged by independent reads, never the model's word.
  const log: { what: string; ok: boolean; detail: string }[] = [];
  const tags = a.action === 'slack_reply' ? [] : mentionNames(a.text);
  const names = after?.assign_to && !tags.some((n) => n.toLowerCase() === after.assign_to!.toLowerCase()) ? [...tags, after.assign_to] : tags;
  if (names.length) {
    // Tags become real mentions, or nothing goes out: a tag that posts as plain "@Name" notifies nobody (5 Dec,
    // CHECKOUT-30743: the requester was only a commenter, so a reporter/assignee-only lookup missed him and it posted
    // as text). Look on the ticket (reporter, assignee, commenters, people they tagged), then in Jira's user search.
    const r = await runExactCall(ctx, issue.id, ATL + 'getJiraIssue', { cloudId: cloud(), issueIdOrKey: a.target, fields: ['reporter', 'assignee', 'comment'], responseContentFormat: 'adf' });
    if (ctx.shuttingDown) return;
    const { accounts, missing } = resolveMentions(names, r.ok ? ticketPeople(r.content) : {});
    for (const n of [...missing]) {
      const u = await runExactCall(ctx, issue.id, ATL + 'lookupJiraAccountId', { cloudId: cloud(), searchString: n });
      if (ctx.shuttingDown) return;
      const id = u.ok ? pickLookedUpUser(u.content, n) : null;
      if (id) { accounts[n.toLowerCase()] = id; missing.splice(missing.indexOf(n), 1); }
    }
    log.push(missing.length
      ? { what: 'Look up tagged people', ok: false, detail: msg('executor.tagNotFound', { names: missing.join(', ') }) }
      : { what: 'Look up tagged people', ok: true, detail: `found ${names.join(', ')}` });
    steps = planSteps(a.action as Action, a.target, a.text, accounts, after);
  }
  if (files.length && log.every((l) => l.ok)) {
    // Files first: a reply that says "attached" must never go out without them.
    const r = await attachViaChrome(ctx, issue.id, a.target, dir, files);
    if (ctx.shuttingDown) return;
    log.push({ what: attachWhat, ok: r.ok, detail: r.detail });
  }
  let postedTs: string | null = null;
  for (const step of log.every((l) => l.ok) ? steps : []) {
    const r = step.route ? await runRoute(ctx, issue.id, a.target, step.route) : await runExactCall(ctx, issue.id, step.tool, step.input);
    if (ctx.shuttingDown) return; // left `executing`: startup recovery flags it for reconciliation
    log.push({ what: step.what, ok: r.ok, detail: r.detail });
    if (step.tool === SLACK_SEND && r.ok) postedTs = slackPostedTs(r.content);
    if (!r.ok) break;
  }

  let verified: Verification | null = null;
  let verifiedOk = false;
  if (a.action === 'slack_reply') {
    // Read the thread back in its own run: the posted message (by its ts, or its text) must be there.
    if (log.length === 1 && log[0].ok) {
      verified = await readBackSlack(ctx, issue.id, a.target, a.text, postedTs);
      if (ctx.shuttingDown) return;
      verifiedOk = verificationPasses('slack_reply', verified);
    }
  } else if (log.some((l) => l.ok)) {
    verified = await readBackJira(ctx, issue.id, a.target, a.text, files.map((f) => f.name), !!after?.assign_to);
    if (ctx.shuttingDown) return;
    verifiedOk = verificationPasses(a.action as Action, verified, after ? { ...after, assigneeId: assigneeOf(steps) } : undefined);
  }
  const allOk = log.length === steps.length + (names.length ? 1 : 0) + (files.length ? 1 : 0) && log.every((l) => l.ok);
  const status = allOk && verifiedOk ? 'done' : log.some((l) => l.ok) ? 'partial' : 'failed';
  store.finishApproval(approvalId, status, { steps: log, verified, ...(postedTs ? { posted_ts: postedTs } : {}) });
  if (status === 'done') store.transition(issue.id, 'done', 'Posted and verified');
  else if (status === 'partial') store.transition(issue.id, 'partial', `Not fully done or not verified: ${log.map((l) => `${l.ok ? '✓' : '✗'} ${l.what}`).join(', ')}`);
  else store.transition(issue.id, 'ready', `Executor failed: ${log[0]?.detail ?? 'unknown error'}`);
  store.addMessage('issue', issue.id, 'system', [
    ...log.map((l) => `${l.ok ? '✓' : '✗'} ${l.what} — ${l.detail}`),
    ...(verified && a.action === 'slack_reply' ? [`Read back: message ${verified.commentFound ? 'found in the thread' : `NOT found in the thread${verified.error ? ` (${verified.error})` : ''}`}`] : []),
    ...(verified && a.action !== 'slack_reply' ? [`Read back: comment ${verified.commentFound ? 'found' : 'NOT found'}, status ${verified.status ?? '?'}, resolution ${verified.resolution ?? 'none'}${after?.assign_to ? `, assignee ${verified.assignee?.name ?? 'none'}` : ''}${verified.attachmentsMissing ? `, attachments ${verified.attachmentsMissing.length ? `MISSING: ${verified.attachmentsMissing.join(', ')}` : 'found'}` : ''}${verified.formatProblems?.length ? `, NOT as approved: ${verified.formatProblems.join('; ')}` : ''}`] : []),
  ].join('\n'));
  bus.publish({ type: 'issue', id: issue.id });
}

/**
 * A GitHub reply: `gh issue comment` (text on stdin) then `gh issue close`, run directly with the user's gh login — no
 * Claude run, nothing to drift. `skip` = steps already done (finishing a partial one). Read back with `gh issue view`.
 */
async function executeGithub(ctx: Ctx, a: ApprovalRow, issueId: number, action: GhAction, skip: Set<string>): Promise<void> {
  const { store } = ctx;
  const all = ghSteps(action, a.target, a.text);
  if (!ctx.config.executor.live) {
    store.finishApproval(a.id, 'dry_run', { steps: all.map((x) => ({ what: x.what, tool: 'gh', input: { args: x.args } })) });
    store.addMessage('issue', issueId, 'system', `Dry run — nothing was posted. Would have done:\n${all.map((x, i) => `${i + 1}. ${x.what} (gh ${x.args.slice(0, 2).join(' ')})`).join('\n')}`);
    bus.publish({ type: 'issue', id: issueId });
    return;
  }
  const todo = all.filter((x) => !skip.has(x.what));
  const log: { what: string; ok: boolean; detail: string }[] = [];
  for (const step of todo) {
    const r = await runGhStep(step);
    if (ctx.shuttingDown) return;
    log.push({ what: step.what, ok: r.ok, detail: r.detail });
    if (!r.ok) break;
  }
  const commentPosted = skip.has('Add the comment') || log.some((l) => l.what === 'Add the comment' && l.ok);
  const rb = commentPosted ? await readBackGithub(a.target, a.text) : null;
  const verified: Verification | null = rb ? { commentFound: rb.commentFound, status: rb.state, resolution: null, closed: rb.state === 'CLOSED', ...(rb.error ? { error: rb.error } : {}) } as Verification : null;
  const ok = log.length === todo.length && log.every((l) => l.ok) && verificationPasses(action, verified);
  const prior = skip.size ? all.filter((x) => skip.has(x.what)).map((x) => ({ what: x.what, ok: true, detail: 'done earlier' })) : [];
  const status = ok ? 'done' : commentPosted ? 'partial' : 'failed';
  store.finishApproval(a.id, status, { steps: [...prior, ...log], verified });
  if (status === 'done') store.transition(issueId, 'done', 'Posted and verified');
  else if (status === 'partial') store.transition(issueId, 'partial', `Not fully done or not verified: ${log.map((l) => `${l.ok ? '✓' : '✗'} ${l.what}`).join(', ')}`);
  else store.transition(issueId, 'ready', `Executor failed: ${log[0]?.detail ?? 'unknown error'}`);
  store.addMessage('issue', issueId, 'system', [
    ...log.map((l) => `${l.ok ? '✓' : '✗'} ${l.what} — ${l.detail}`),
    ...(rb ? [`Read back: comment ${rb.commentFound ? 'found' : 'NOT found'}, issue ${rb.state?.toLowerCase() ?? '?'}${rb.error ? ` (${rb.error})` : ''}`] : []),
  ].join('\n'));
  bus.publish({ type: 'issue', id: issueId });
}

/**
 * Finishes a partly done Jira approval: re-runs only the planned steps that didn't succeed (e.g. the move to Complete
 * and the resolution after the comment went out), then reads the ticket back again. Same content check as execute():
 * the reply, the attached files and the investigation must be exactly what was approved. Only after the comment posted.
 */
export async function finishApproval(ctx: Ctx, issueId: number): Promise<void> {
  const { store } = ctx;
  const issue = store.getIssue(issueId);
  if (!issue || issue.state !== 'partial') throw new ApprovalError(`issue is ${issue?.state ?? 'missing'}, not partly done`);
  const a = store.approvals(issueId).filter((x) => x.action !== EDIT_ACTION).at(-1);
  if (a?.status === 'partial' && a.action === 'slack_reply') return recheckSlack(ctx, issue, a);
  if (a?.status === 'partial' && isGhAction(a.action)) {
    const prior = (JSON.parse(a.result ?? '{}') as { steps?: { what: string; ok: boolean }[] }).steps ?? [];
    const done = new Set(prior.filter((x) => x.ok).map((x) => x.what));
    if (!done.has('Add the comment')) throw new ApprovalError("the comment didn't post — approve again instead");
    store.transition(issueId, 'approved', 'Finishing on GitHub');
    bus.publish({ type: 'issue', id: issueId });
    void executeGithub(ctx, a, issueId, a.action, done).catch((e) => ctx.log(`finish crashed: ${(e as Error).message}`));
    return;
  }
  if (!a || a.status !== 'partial') throw new ApprovalError('no partly done approval to finish');
  const prior = (JSON.parse(a.result ?? '{}') as { steps?: { what: string; ok: boolean; detail: string }[] }).steps ?? [];
  const done = new Set(prior.filter((s) => s.ok).map((s) => s.what));
  if (!done.has('Add the comment')) throw new ApprovalError("the comment didn't post — approve again instead");
  const planned = plannedAction(issue, store.result(issue));
  const approvedFiles: AttachFile[] = a.attachments ? JSON.parse(a.attachments) : [];
  let files: AttachFile[] | null;
  try { files = digestFiles(issueFolder(ctx, issueId), approvedFiles.map((f) => f.name)); } catch { files = null; }
  const nowHash = planned && issue.draft_text != null && files
    ? approvalHash({ issue_id: issueId, action: planned.action, target: planned.target, text: issue.draft_text, inv_version: issue.inv_version, attachments: files, after: planned.after })
    : null;
  if (nowHash !== a.hash) throw new ApprovalError('the reply, an attached file or the investigation changed since you approved — finish it in Jira by hand');

  // A remaining assign step needs the person's accountId again (looked up on the ticket, then in Jira's user search).
  const after = a.action === 'jira_comment' ? planned?.after : undefined;
  const accounts: Record<string, string> = {};
  if (after?.assign_to && !done.has(`Assign to ${after.assign_to}`)) {
    const id = await lookupPerson(ctx, issueId, a.target, after.assign_to);
    if (!id) throw new ApprovalError(msg('executor.tagNotFound', { names: after.assign_to }));
    accounts[after.assign_to.toLowerCase()] = id;
  }
  const all = planSteps(a.action as Action, a.target, a.text, accounts, after);
  const steps = all.filter((s) => !done.has(s.what));
  store.transition(issueId, 'approved', `Finishing: ${steps.map((s) => s.what).join(', ')}`);
  bus.publish({ type: 'issue', id: issueId });
  void (async () => {
    const log: { what: string; ok: boolean; detail: string }[] = [];
    for (const step of steps) {
      const r = step.route ? await runRoute(ctx, issueId, a.target, step.route) : await runExactCall(ctx, issueId, step.tool, step.input);
      if (ctx.shuttingDown) return;
      log.push({ what: step.what, ok: r.ok, detail: r.detail });
      if (!r.ok) break;
    }
    const verified = await readBackJira(ctx, issueId, a.target, a.text, approvedFiles.map((f) => f.name), !!after?.assign_to);
    if (ctx.shuttingDown) return;
    const ok = log.length === steps.length && log.every((l) => l.ok) && verificationPasses(a.action as Action, verified, after ? { ...after, assigneeId: assigneeOf(all) ?? accounts[after.assign_to?.toLowerCase() ?? ''] } : undefined);
    store.finishApproval(a.id, ok ? 'done' : 'partial', { steps: [...prior.filter((s) => s.ok), ...log], verified });
    if (ok) store.transition(issueId, 'done', 'Posted and verified');
    else store.transition(issueId, 'partial', `Not fully done or not verified: ${log.map((l) => `${l.ok ? '✓' : '✗'} ${l.what}`).join(', ')}`);
    store.addMessage('issue', issueId, 'system', [
      ...log.map((l) => `${l.ok ? '✓' : '✗'} ${l.what} — ${l.detail}`),
      `Read back: comment ${verified.commentFound ? 'found' : 'NOT found'}, status ${verified.status ?? '?'}, resolution ${verified.resolution ?? 'none'}${verified.attachmentsMissing ? `, attachments ${verified.attachmentsMissing.length ? `MISSING: ${verified.attachmentsMissing.join(', ')}` : 'found'}` : ''}`,
    ].join('\n'));
    bus.publish({ type: 'issue', id: issueId });
  })().catch((e) => ctx.log(`finish crashed: ${(e as Error).message}`));
}

/** Key-order-independent JSON, for comparing a tool call's input with the planned one. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export interface ExactCallResult { ok: boolean; detail: string; content: unknown }

/**
 * Runs claude with only `tool` allowed and requires exactly one call to it with exactly `input`.
 * Any other call, a second call, or a changed input kills the run. Success = that one call's
 * tool_result came back without an error — the model's own summary is ignored.
 */
export async function runExactCall(ctx: Ctx, issueId: number, tool: string, input: Record<string, unknown>, opts: { env?: Record<string, string> } = {}): Promise<ExactCallResult> {
  // No call made = nothing was sent, so running the step again is always safe (2 more tries). 1 Dec, CHECKOUT-30651:
  // claude.ai Atlassian was still connecting (wait, then retry). 2 Dec, CHECKOUT-30676: the model wrote the call out as
  // text instead of calling the tool (retry at once).
  for (let attempt = 0; ; attempt++) {
    const r = await exactCallOnce(ctx, issueId, tool, input, opts);
    if (!r.noCall || attempt >= CONNECT_RETRY_DELAYS_MS.length) return r.result;
    const wait = r.notReady ? CONNECT_RETRY_DELAYS_MS[attempt] : 0;
    ctx.log(`executor: ${tool} — no call made (${r.notReady ? 'connector still connecting' : 'the model answered without calling it'}); retrying${wait ? ` in ${wait / 1000}s` : ''}`);
    if (wait) await new Promise((ok) => setTimeout(ok, wait));
  }
}

/** Waits between retries of a step whose connector was still connecting (no waits under vitest). */
export const CONNECT_RETRY_DELAYS_MS = process.env.VITEST ? [0, 0] : [5_000, 15_000];

/** The claude.ai connector a tool belongs to, as the init event names it ("claude.ai Atlassian"). */
export const connectorOf = (tool: string): string | null => {
  const m = /^mcp__claude_ai_([^_]+(?:_[^_]+)*?)__/.exec(tool);
  if (m) return `claude.ai ${m[1].replace(/_/g, ' ')}`;
  const p = /^mcp__plugin_([^_]+)_(.+?)__/.exec(tool); // mcp__plugin_kwikscout_kwik-db__run_query → plugin:kwikscout:kwik-db
  return p ? `plugin:${p[1]}:${p[2]}` : null;
};

/** Why a run made no call, in words a session can act on (#70: save_query said only "no tool call made" while KwikScout was down). */
export function noCallDetail(server: string | null, status: string | undefined, error: string | null | undefined): string {
  const why = !server || !status || status === 'connected' ? ''
    : status === 'pending' ? ' (connector still connecting)'
    : ` (${server} is ${status}: ${server.startsWith('plugin:kwikscout') ? 'the KwikScout backend is unreachable' : 'that connector is unreachable'} — use another source for now)`;
  return `no tool call made${why}${error ? ` (${error})` : ''}`;
}

async function exactCallOnce(ctx: Ctx, issueId: number, tool: string, input: Record<string, unknown>, opts: { env?: Record<string, string> }): Promise<{ result: ExactCallResult; notReady: boolean; noCall: boolean }> {
  const want = canonical(input);
  let calls = 0;
  let callId: string | null = null;
  let abortReason: string | null = null;
  let result: { isError: boolean; content: unknown } | null = null;
  const res = await agentRun(ctx, {
    kind: 'executor', owner: { type: 'issue', id: issueId }, readOnly: false,
    prompt: executorStepPrompt(tool, input), limits: ctx.config.runs.executor, tools: executorFlags(tool), env: opts.env,
    onToolUse: (c) => {
      calls++;
      if (calls > 1) abortReason = `refused: more than one tool call (${c.name})`;
      else if (c.name !== tool) abortReason = `refused: unexpected tool ${c.name}`;
      else if (canonical(c.input) !== want) abortReason = 'refused: tool input differs from the approved step';
      else callId = c.id;
      return abortReason ?? undefined;
    },
    onToolResult: (id, isError, content) => { if (id === callId) result = { isError, content }; },
  });
  if (abortReason) return { result: { ok: false, detail: abortReason, content: null }, notReady: false, noCall: false };
  const r = result as { isError: boolean; content: unknown } | null;
  if (calls === 0) {
    const server = connectorOf(tool);
    const notReady = server != null && res.mcpServers[server] === 'pending';
    return { result: { ok: false, detail: noCallDetail(server, server ? res.mcpServers[server] : undefined, res.error), content: null }, notReady, noCall: true };
  }
  if (calls !== 1 || !r) return { result: { ok: false, detail: 'no tool result', content: null }, notReady: false, noCall: false };
  if (r.isError) return { result: { ok: false, detail: `tool error: ${toolText(r.content).slice(0, 300)}`, content: r.content }, notReady: false, noCall: false };
  return { result: { ok: true, detail: 'tool call succeeded', content: r.content }, notReady: false, noCall: false };
}

/** A transition Jira offers: its own name and the status it leads to (they differ: "New-todo" → TO DO). */
export interface Transition { id: string; name: string; to: string | null }

/** The transitions a getTransitionsForJiraIssue result offers. */
export function transitionsOf(content: unknown): Transition[] {
  try {
    const j = JSON.parse(toolText(content)) as { transitions?: { id?: unknown; name?: unknown; isAvailable?: unknown; to?: { name?: unknown } }[] };
    return (j.transitions ?? []).filter((t) => t.isAvailable !== false && typeof t.id === 'string' && typeof t.name === 'string')
      .map((t) => ({ id: t.id as string, name: t.name as string, to: typeof t.to?.name === 'string' ? t.to.name : null }));
  } catch { return []; }
}

/** Whether a path step names this transition, or the status it leads to. */
const fits = (t: Transition, step: string) => [t.name, t.to].some((n) => n?.toLowerCase() === step.toLowerCase());

/** Index of the furthest path step after `after` that the ticket offers now, or -1. */
export function nextHop(path: string[], offered: Transition[], after: number): number {
  for (let i = path.length - 1; i > after; i--) if (offered.some((t) => fits(t, path[i]))) return i;
  return -1;
}

/**
 * Moves the ticket along `path` by name: read the offered transitions (exact call), take the furthest step on the path,
 * transition by that id (exact call), repeat until the last step is done. Never goes backwards; stops when nothing fits.
 */
export async function runRoute(ctx: Ctx, issueId: number, key: string, path: string[]): Promise<ExactCallResult> {
  const base = { cloudId: cloud(), issueIdOrKey: key };
  const went: string[] = [];
  let at = -1;
  while (at < path.length - 1) {
    const t = await runExactCall(ctx, issueId, ATL + 'getTransitionsForJiraIssue', base);
    if (ctx.shuttingDown || !t.ok) return { ok: false, detail: `reading transitions: ${t.detail}`, content: null };
    const offered = transitionsOf(t.content);
    const i = nextHop(path, offered, at);
    if (i < 0) {
      return { ok: false, content: null, detail: `no way to ${path.at(-1)} from here${went.length ? ` (after ${went.join(' → ')})` : ''} — Jira offers: ${offered.map((o) => (o.to && o.to !== o.name ? `${o.name} (→ ${o.to})` : o.name)).join(', ') || 'nothing'}` };
    }
    const id = offered.find((o) => fits(o, path[i]))!.id;
    const r = await runExactCall(ctx, issueId, ATL + 'transitionJiraIssue', { ...base, transition: { id } });
    if (!r.ok) return { ok: false, content: null, detail: `${path[i]}: ${r.detail}` };
    went.push(path[i]);
    at = i;
  }
  return { ok: true, content: null, detail: `moved via ${went.join(' → ')}` };
}

export interface Verification {
  commentFound: boolean; commentId?: string; status: string | null; closed?: boolean; resolution: string | null; error?: string;
  /** Set when files were attached: the approved file names not on the ticket. */
  attachmentsMissing?: string[];
  /** Tags that posted as plain text and URLs that aren't links, in the posted comment. */
  formatProblems?: string[];
  /** Read when the card assigns someone (jira_after). */
  assignee?: { id: string | null; name: string | null };
}

/** The accountId an assign step (other than the user's own) sets, if the plan has one. */
export function assigneeOf(steps: Step[]): string | undefined {
  const s = steps.find((x) => x.what.startsWith('Assign to ') && x.what !== SELF_ASSIGN);
  return ((s?.input.fields as { assignee?: { accountId?: string } } | undefined)?.assignee?.accountId) ?? undefined;
}

/** One person's accountId: on the ticket (reporter, assignee, commenters, people they tagged), then Jira's user search. */
async function lookupPerson(ctx: Ctx, issueId: number, key: string, name: string): Promise<string | null> {
  const r = await runExactCall(ctx, issueId, ATL + 'getJiraIssue', { cloudId: cloud(), issueIdOrKey: key, fields: ['reporter', 'assignee', 'comment'], responseContentFormat: 'adf' });
  const { accounts } = resolveMentions([name], r.ok ? ticketPeople(r.content) : {});
  if (accounts[name.toLowerCase()]) return accounts[name.toLowerCase()];
  const u = await runExactCall(ctx, issueId, ATL + 'lookupJiraAccountId', { cloudId: cloud(), searchString: name });
  return u.ok ? pickLookedUpUser(u.content, name) : null;
}

/** Text of a tool_result's content (string or [{type:'text', text}]). */
function toolText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('');
  return '';
}

/** Plain text of a Jira comment body: a string, or Atlassian Document Format. */
export function adfText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'mention') return (n as { attrs?: { text?: string } }).attrs?.text ?? '';
  if (n.type === 'hardBreak') return '\n';
  const inner = (n.content ?? []).map(adfText);
  return n.type === 'paragraph' || n.type === 'heading' ? `${inner.join('')}\n` : inner.join('');
}

const norm = (t: string) => t.replace(/\s+/g, ' ').trim();

/** A person's name for comparing: some Jira accounts' display name is their email ("anil.patel@example.co" = "Anil Patel"). */
const nameKey = (n: string) => n.replace(/^@/, '').toLowerCase().replace(/^([\w.]+)@\S+$/, (_m, user: string) => user.replace(/[._]/g, ' '));
const foldNames = (t: string) => t.replace(/@[\w.]+@[\w-]+(\.[\w-]+)+/g, (m) => `@${nameKey(m)}`).toLowerCase();

/** Whether a Jira comment body is this text (as posted: tags read back as @Name, or as typed if they didn't resolve). */
export function commentMatches(body: unknown, text: string): boolean {
  const got = norm(adfText(body));
  return got === norm(text) || foldNames(got) === foldNames(norm(shownText(text)));
}

/** A getJiraIssue result's issue, as far as we read it. */
type JiraIssueJson = { fields?: {
  status?: { name?: string; statusCategory?: { key?: string } }; resolution?: { name?: string } | null;
  comment?: { comments?: { id?: string; body?: unknown; author?: { accountId?: string; displayName?: string } }[] };
  reporter?: { accountId?: string; displayName?: string } | null; assignee?: { accountId?: string; displayName?: string } | null;
  attachment?: { filename?: string }[];
} };

/** The issue inside a getJiraIssue result: the connector wraps it as {issues: {nodes: [issue]}}; older shape is bare. */
export function jiraIssueOf(content: unknown): JiraIssueJson | null {
  try {
    const j = JSON.parse(toolText(content)) as JiraIssueJson & { issues?: { nodes?: JiraIssueJson[] } };
    return j.issues?.nodes?.[0] ?? j;
  } catch { return null; }
}

/** Everyone on the ticket: reporter, assignee, comment authors and people tagged in comments (lower-cased display name → accountId). */
export function ticketPeople(content: unknown): Record<string, string> {
  const f = jiraIssueOf(content)?.fields;
  const out: Record<string, string> = {};
  const add = (name?: string, id?: string) => { if (name && id) out[name.replace(/^@/, '').toLowerCase()] ??= id; };
  for (const p of [f?.reporter, f?.assignee]) add(p?.displayName, p?.accountId);
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const node = n as { type?: string; attrs?: { id?: string; text?: string }; content?: unknown[] };
    if (node.type === 'mention') add(node.attrs?.text, node.attrs?.id);
    (node.content ?? []).forEach(walk);
  };
  for (const c of f?.comment?.comments ?? []) { add(c.author?.displayName, c.author?.accountId); walk(c.body); }
  return out;
}

/**
 * Each tag's accountId from the people on the ticket: the exact display name, else the one person whose name starts
 * with it ("Arun" → "Arun Tandon") or whose email-style name it is ("anil.patel"). Ambiguous = missing.
 */
export function resolveMentions(names: string[], people: Record<string, string>): { accounts: Record<string, string>; missing: string[] } {
  const accounts: Record<string, string> = {};
  const missing: string[] = [];
  for (const n of names) {
    const k = n.toLowerCase();
    let id = people[k];
    if (!id) {
      const ids = new Set(Object.entries(people).filter(([p]) => p.startsWith(`${k} `) || p.split('@')[0] === k || nameKey(p) === nameKey(k)).map(([, v]) => v));
      if (ids.size === 1) id = [...ids][0];
    }
    if (id) accounts[k] = id; else missing.push(n);
  }
  return { accounts, missing };
}

/** The accountId from a lookupJiraAccountId result: the one active user with exactly this name, or the only user found. */
export function pickLookedUpUser(content: unknown, name: string): string | null {
  const users: { accountId?: string; displayName?: string; active?: boolean }[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if (typeof o.accountId === 'string') users.push(o as never); else Object.values(o).forEach(walk);
  };
  try { walk(JSON.parse(toolText(content))); } catch { return null; }
  const live = users.filter((u) => u.active !== false && u.accountId);
  const exact = live.filter((u) => nameKey(u.displayName ?? '') === nameKey(name));
  if (exact.length === 1) return exact[0].accountId!;
  return live.length === 1 ? live[0].accountId! : null;
}

/** What didn't survive posting: tags that aren't mentions, URLs that aren't links (only checkable on an ADF body). */
export function formatProblems(body: unknown, text: string): string[] {
  if (!body || typeof body !== 'object') return [];
  const mentions: string[] = [];
  const links: string[] = [];
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const node = n as AdfNode;
    if (node.type === 'mention') mentions.push(node.attrs?.text ?? '');
    for (const m of node.marks ?? []) if (m.type === 'link' && m.attrs?.href) links.push(m.attrs.href);
    (node.content ?? []).forEach(walk);
  };
  walk(body);
  const out: string[] = [];
  for (const n of mentionNames(text)) if (!mentions.some((m) => nameKey(m) === nameKey(n))) out.push(`@${n} is plain text, not a mention`);
  for (const u of urlsIn(text)) if (!links.includes(u)) out.push(`${u} is not a link`);
  return out;
}

/** Parses a getJiraIssue tool result into what we verify. A tagged comment reads back with @Name. */
export function parseJiraReadBack(content: unknown, expectText: string, expectFiles: string[] = [], withAssignee = false): Verification {
  const issue = jiraIssueOf(content);
  if (!issue) return { commentFound: false, status: null, resolution: null, error: 'unreadable getJiraIssue result' };
  const comments = issue.fields?.comment?.comments ?? [];
  const match = comments.find((c) => commentMatches(c.body, expectText));
  return {
    commentFound: !!match, ...(match?.id ? { commentId: match.id } : {}),
    status: issue.fields?.status?.name ?? null,
    ...(issue.fields?.status?.statusCategory?.key ? { closed: issue.fields.status.statusCategory.key === 'done' } : {}),
    resolution: issue.fields?.resolution?.name ?? null,
    ...(expectFiles.length ? { attachmentsMissing: expectFiles.filter((n) => !(issue.fields?.attachment ?? []).some((x) => x.filename === n)) } : {}),
    ...(match && formatProblems(match.body, expectText).length ? { formatProblems: formatProblems(match.body, expectText) } : {}),
    ...(withAssignee ? { assignee: { id: issue.fields?.assignee?.accountId ?? null, name: issue.fields?.assignee?.displayName ?? null } } : {}),
  };
}

// Closing actions must end closed with this exact resolution. The final status *name* differs from the transition's
// (the "Complete" transition lands in status "Done"), so a closed status category counts; the name is a fallback.
function expected(action: JiraAction): { status: string | null; resolution: string | null } {
  const c = action === 'jira_comment' ? undefined : team().jira.closes[action];
  return c ? { status: c.status, resolution: c.resolution.name } : { status: null, resolution: null };
}

/**
 * `after` (a non-closing card's jira_after): the ticket must now be assigned to that person and sit in the path's last
 * status (#61: a redirect reported "Posted and verified" with the ticket unmoved).
 */
export function verificationPasses(action: Action, v: Verification | null, after?: JiraAfter & { assigneeId?: string }): boolean {
  if (action === 'slack_reply') return !!v && !v.error && v.commentFound;
  if (isGhAction(action)) return githubPasses(action, v ? { commentFound: v.commentFound, state: v.status, error: v.error } : null);
  if (!v || v.error || !v.commentFound || v.attachmentsMissing?.length || v.formatProblems?.length) return false;
  if (after?.assign_to && (!after.assigneeId || v.assignee?.id !== after.assigneeId)) return false;
  if (after?.move_to?.length && v.status?.toLowerCase() !== after.move_to.at(-1)!.toLowerCase()) return false;
  const e = expected(action);
  const closedOk = e.status == null || v.closed === true || v.status === e.status;
  return closedOk && (e.resolution == null || v.resolution === e.resolution);
}

const SLACK_SEND = 'mcp__claude_ai_Slack__slack_send_message';

/** The ts of a message slack_send_message posted (from its result's message_context / link). */
export function slackPostedTs(content: unknown): string | null {
  const t = toolText(content);
  try { const j = JSON.parse(t) as { message_context?: { message_ts?: string } }; if (j.message_context?.message_ts) return j.message_context.message_ts; } catch { /* not JSON */ }
  return t.match(/\b(\d{10}\.\d{6})\b/)?.[1] ?? null;
}

/** Whether a slack_read_thread result contains the posted message: its ts, or its text (whitespace/markup-insensitive). */
export function parseSlackReadBack(content: unknown, text: string, postedTs: string | null): Verification {
  const t = toolText(content);
  if (!t) return { commentFound: false, status: null, resolution: null, error: 'empty slack_read_thread result' };
  // Slack renders markup differently from how it was sent: <@U123> comes back as <@U123|Name>, links as <url|text>.
  const flat = (x: string) => x.replace(/\\n/g, ' ')
    .replace(/<([@#!][^>|]+)(\|[^>]*)?>/g, '$1').replace(/<(https?:[^>|]+)\|([^>]*)>/g, '$2').replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/[*_`>~]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const probe = flat(text).slice(0, 80);
  const found = (!!postedTs && t.includes(postedTs)) || (probe.length > 10 && flat(t).includes(probe));
  return { commentFound: found, status: found ? 'posted' : null, resolution: null };
}

/** A Slack reply that posted but didn't read back: read the thread again (never posts a second time). */
async function recheckSlack(ctx: Ctx, issue: IssueRow, a: ApprovalRow): Promise<void> {
  const res = JSON.parse(a.result ?? '{}') as { steps?: { what: string; ok: boolean; detail: string }[]; posted_ts?: string };
  const prior = res.steps ?? [];
  if (!prior[0]?.ok) throw new ApprovalError("the reply didn't post — approve again instead");
  const v = await readBackSlack(ctx, issue.id, a.target, a.text, res.posted_ts ?? null);
  const ok = verificationPasses('slack_reply', v);
  ctx.store.finishApproval(a.id, ok ? 'done' : 'partial', { steps: prior, verified: v, ...(res.posted_ts ? { posted_ts: res.posted_ts } : {}) });
  if (ok) ctx.store.transition(issue.id, 'done', 'Posted and verified');
  ctx.store.addMessage('issue', issue.id, 'system', `Read back: message ${ok ? 'found in the thread' : 'still NOT found in the thread'}`);
  bus.publish({ type: 'issue', id: issue.id });
}

/** Reads the Slack thread back in its own exact-call run (only slack_read_thread allowed). */
async function readBackSlack(ctx: Ctx, issueId: number, target: string, text: string, postedTs: string | null): Promise<Verification> {
  const [channel, ts] = target.split(':');
  const read = () => runExactCall(ctx, issueId, 'mcp__claude_ai_Slack__slack_read_thread', { channel_id: channel, message_ts: ts });
  let r = await read();
  if (!r.ok && /no tool call|no tool result/.test(r.detail)) r = await read(); // a read run that didn't read: once more
  if (!r.ok) return { commentFound: false, status: null, resolution: null, error: r.detail };
  return parseSlackReadBack(r.content, text, postedTs);
}

/** Independent read of the ticket (its own exact-call run with only getJiraIssue allowed). */
async function readBackJira(ctx: Ctx, issueId: number, key: string, text: string, files: string[] = [], withAssignee = false): Promise<Verification> {
  const fields = ['status', 'resolution', 'comment', ...(files.length ? ['attachment'] : []), ...(withAssignee ? ['assignee'] : [])];
  const r = await runExactCall(ctx, issueId, ATL + 'getJiraIssue', { cloudId: cloud(), issueIdOrKey: key, fields, responseContentFormat: 'adf' });
  if (!r.ok) return { commentFound: false, status: null, resolution: null, error: r.detail };
  return parseJiraReadBack(r.content, text, files, withAssignee);
}
