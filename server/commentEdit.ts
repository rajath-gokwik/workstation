// Edit posted comment: replace the text of the Jira comment the console posted live on an issue.
// Same safety model as approvals: you approve the exact new text; the executor makes narrow exact-call runs
// (find the comment by its posted text → update it by id → read it back). No new comment, no transitions,
// and the issue's state never changes. Edits are never retried after an interruption.
import { bus } from './events.ts';
import {
  approvalHash, ApprovalError, ATL, cloud, commentBody, commentMatches, jiraIssueOf, mentionNames, resolveMentions, runExactCall, ticketPeople,
} from './executor.ts';
import { msg } from './messages.ts';
import type { Ctx } from './runs.ts';
import type { ApprovalRow, Store } from './store.ts';

export const EDIT_ACTION = 'jira_comment_edit';
const POSTS_A_COMMENT = new Set(['jira_comment', 'jira_comment_close_alert', 'jira_comment_close_third_party', 'jira_comment_close_not_an_issue', 'jira_comment_close_sr', EDIT_ACTION]);
const COMMENT_STEPS = new Set(['Add the comment', 'Edit the comment']);

export interface PostedComment { approvalId: number; target: string; text: string; postedAt: string }

/** The comment step of a finished approval reached Jira. */
function commentWentOut(a: ApprovalRow): boolean {
  if (a.status === 'done') return true;
  if (a.status !== 'partial' || !a.result) return false;
  try {
    const steps = (JSON.parse(a.result) as { steps?: { what: string; ok: boolean }[] }).steps ?? [];
    return steps.some((s) => COMMENT_STEPS.has(s.what) && s.ok);
  } catch { return false; }
}

/** The latest comment the console posted live on this issue — what an edit replaces. */
export function postedComment(store: Store, issueId: number): PostedComment | null {
  const a = store.approvals(issueId).reverse()
    .find((x) => POSTS_A_COMMENT.has(x.action) && !x.dry_run && commentWentOut(x));
  return a ? { approvalId: a.id, target: a.target, text: a.text, postedAt: a.executed_at ?? a.approved_at } : null;
}

/** An action is pending or running on the issue. */
export function actionRunning(store: Store, issueId: number): boolean {
  return store.approvals(issueId).some((a) => a.status === 'pending' || a.status === 'executing');
}

/** Records an edit approval bound to the exact new text and the posted comment it replaces, then runs it. */
export function approveEdit(ctx: Ctx, issueId: number, body: { from: number; text: string }): { approvalId: number } {
  const { store } = ctx;
  const issue = store.getIssue(issueId);
  if (!issue) throw new ApprovalError('issue not found', 404);
  const posted = postedComment(store, issueId);
  if (!posted) throw new ApprovalError(msg('edit.noPosted'));
  if (body.from !== posted.approvalId) throw new ApprovalError(msg('edit.changed'));
  if (actionRunning(store, issueId)) throw new ApprovalError(msg('edit.busy'));
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw new ApprovalError('empty reply text', 400);
  // Same words are fine when they carry tags: resending turns plain-text [~Name] into real mentions.
  if (text === posted.text.trim() && !mentionNames(text).length) throw new ApprovalError(msg('edit.same'), 400);
  const a = store.insertApproval({
    issue_id: issueId, action: EDIT_ACTION, target: posted.target, text, inv_version: issue.inv_version,
    hash: approvalHash({ issue_id: issueId, action: EDIT_ACTION, target: posted.target, text, inv_version: issue.inv_version }),
    dry_run: ctx.config.executor.live ? 0 : 1, edits_approval_id: posted.approvalId,
  });
  bus.publish({ type: 'issue', id: issueId });
  void executeEdit(ctx, a.id).catch((e) => ctx.log(`comment edit crashed: ${(e as Error).message}`));
  return { approvalId: a.id };
}

/** Runs an edit approval: find → update → read back. */
export async function executeEdit(ctx: Ctx, approvalId: number): Promise<void> {
  const { store } = ctx;
  const a = store.getApproval(approvalId);
  if (!a || a.action !== EDIT_ACTION || !store.claimApproval(approvalId)) return;
  const key = a.target;
  const done = (status: ApprovalRow['status'], result: object, note: string) => {
    store.finishApproval(approvalId, status, result);
    store.addMessage('issue', a.issue_id, 'system', note);
    bus.publish({ type: 'issue', id: a.issue_id });
  };

  // Still replacing the latest posted comment? (Another edit may have landed since this was approved.)
  const posted = postedComment(store, a.issue_id);
  if (!posted || posted.approvalId !== a.edits_approval_id) return done('refused', { reason: 'posted comment changed' }, msg('edit.failed', { key, detail: msg('edit.changed') }));
  if (!ctx.config.executor.live) return done('dry_run', { replaces: posted.approvalId }, msg('edit.dryRun', { key }));

  const steps: { what: string; ok: boolean; detail: string }[] = [];
  const read = () => runExactCall(ctx, a.issue_id, ATL + 'getJiraIssue', {
    cloudId: cloud(), issueIdOrKey: key, fields: ['comment', 'reporter', 'assignee'], responseContentFormat: 'adf',
  });

  // 1. Find the comment by the text the console posted.
  const before = await read();
  if (ctx.shuttingDown) return;
  const comments = jiraIssueOf(before.content)?.fields?.comment?.comments ?? [];
  const found = before.ok ? comments.find((c) => c.id && commentMatches(c.body, posted.text)) : undefined;
  steps.push({ what: 'Find the posted comment', ok: !!found, detail: found ? `comment ${found.id}` : before.ok ? 'not found' : before.detail });
  if (!found) return done('failed', { steps }, msg('edit.failed', { key, detail: before.ok ? msg('edit.notFound') : before.detail }));

  // 2. Update it by id (tags become real mentions of people on the ticket).
  const input = { cloudId: cloud(), issueIdOrKey: key, commentId: found.id!, ...commentBody(a.text, resolveMentions(mentionNames(a.text), ticketPeople(before.content)).accounts) };
  const upd = await runExactCall(ctx, a.issue_id, ATL + 'addCommentToJiraIssue', input);
  if (ctx.shuttingDown) return;
  steps.push({ what: 'Edit the comment', ok: upd.ok, detail: upd.detail });
  if (!upd.ok) return done('failed', { steps, commentId: found.id }, msg('edit.failed', { key, detail: upd.detail }));

  // 3. Independent read-back: that comment id now has the new text.
  const after = await read();
  if (ctx.shuttingDown) return;
  const now = (jiraIssueOf(after.content)?.fields?.comment?.comments ?? []).find((c) => c.id === found.id);
  const verified = after.ok && !!now && commentMatches(now.body, a.text);
  return verified
    ? done('done', { steps, commentId: found.id, verified: true }, msg('edit.done', { key }))
    : done('partial', { steps, commentId: found.id, verified: false }, msg('edit.unverified', { key }));
}
