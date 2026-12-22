import { afterEach, describe, expect, it } from 'vitest';
import { setSpawner } from '../server/claude.ts';
import { approveEdit, EDIT_ACTION, postedComment } from '../server/commentEdit.ts';
import { recoverApprovals } from '../server/recovery.ts';
import { argAfter, fakeClaude, GOOD_RESULT, init, result, settle, tmpCtx, toolResult, toolUse, type FakeCall } from './helpers.ts';

afterEach(() => setSpawner(null));

const ATL = 'mcp__claude_ai_Atlassian__';
const OLD = '[~Arun Tandon] Only one shopper was redirected.';
const NEW = '[~Arun Tandon] Only one shopper was redirected, on 18 Nov.';
const tool = (c: FakeCall) => argAfter(c, '--allowedTools');
const plannedInput = (c: FakeCall) => JSON.parse(c.prompt.slice(c.prompt.indexOf('{')));
const plain = (t: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
const ticket = (body: unknown) => JSON.stringify({ issues: { nodes: [{ fields: {
  reporter: { accountId: 'acc-arun', displayName: 'Arun Tandon' },
  comment: { comments: [{ id: '99', body: plain('someone else') }, { id: '704383', body }] },
} }] } });

/** A done issue whose comment the console posted live. */
function postedIssue(live = true) {
  const ctx = tmpCtx();
  ctx.config.executor.live = live;
  const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 't' })!;
  ctx.store.transition(id, 'investigating');
  ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(GOOD_RESULT), inv_version: 1, draft_text: OLD });
  const a = ctx.store.insertApproval({ issue_id: id, action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: OLD, inv_version: 1, hash: 'h', dry_run: 0 });
  ctx.store.finishApproval(a.id, 'done', { steps: [] });
  ctx.store.transition(id, 'approved');
  ctx.store.transition(id, 'done');
  return { ctx, id, from: a.id };
}

describe('Edit posted comment', () => {
  it('finds the comment by its posted text, updates it by id with a real mention, reads it back; the issue stays done', async () => {
    const { ctx, id, from } = postedIssue();
    let updated: unknown = null;
    const calls = fakeClaude((c) => {
      const input = plannedInput(c);
      if (tool(c) === ATL + 'addCommentToJiraIssue') updated = JSON.parse(input.commentBody);
      const out = tool(c) === ATL + 'getJiraIssue' ? ticket(updated ?? plain(OLD)) : 'ok';
      return [init([tool(c)]), toolUse(tool(c), input), toolResult(out), result('{"ok": true}')];
    });
    const { approvalId } = approveEdit(ctx, id, { from, text: NEW });
    await settle(ctx);
    expect(calls.map(tool)).toEqual([ATL + 'getJiraIssue', ATL + 'addCommentToJiraIssue', ATL + 'getJiraIssue']);
    const upd = plannedInput(calls[1]);
    expect(upd).toMatchObject({ issueIdOrKey: 'CHECKOUT-1', commentId: '704383', contentFormat: 'adf' });
    expect(JSON.stringify(updated)).toContain('"id":"acc-arun"');
    const a = ctx.store.getApproval(approvalId)!;
    expect(a.status).toBe('done');
    expect(a.action).toBe(EDIT_ACTION);
    expect(ctx.store.getIssue(id)!.state).toBe('done');
    expect(ctx.store.messages('issue', id).at(-1)!.text).toMatch(/Edited the comment on CHECKOUT-1/);
    expect(postedComment(ctx.store, id)!.text).toBe(NEW); // the next edit replaces this text
  });

  it("changes nothing when the comment isn't on the ticket any more (edited or deleted in Jira)", async () => {
    const { ctx, id, from } = postedIssue();
    const calls = fakeClaude((c) => [init([tool(c)]), toolUse(tool(c), plannedInput(c)), toolResult(ticket(plain('rewritten by hand'))), result('{}')]);
    const { approvalId } = approveEdit(ctx, id, { from, text: NEW });
    await settle(ctx);
    expect(calls.map(tool)).toEqual([ATL + 'getJiraIssue']);
    expect(ctx.store.getApproval(approvalId)!.status).toBe('failed');
    expect(ctx.store.messages('issue', id).at(-1)!.text).toMatch(/wasn’t found/);
  });

  it('refuses: nothing posted, stale view, same text, empty text, action running', async () => {
    const { ctx, id, from } = postedIssue();
    fakeClaude(() => []);
    const fresh = tmpCtx();
    const other = fresh.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-2', title: 't' })!;
    expect(() => approveEdit(fresh, other, { from: 1, text: NEW })).toThrow(/no posted comment/);
    expect(() => approveEdit(ctx, id, { from: from + 1, text: NEW })).toThrow(/changed since you loaded it/);
    expect(() => approveEdit(ctx, id, { from, text: ` ${OLD} ` })).not.toThrow(); // tagged: resend makes real mentions
    ctx.store.finishApproval(ctx.store.approvals(id).at(-1)!.id, 'refused', {});
    const u = postedIssue();
    u.ctx.store.finishApproval(u.from, 'done', {});
    u.ctx.store.db.prepare('UPDATE approvals SET text = ? WHERE id = ?').run('no tags here', u.from);
    expect(() => approveEdit(u.ctx, u.id, { from: u.from, text: 'no tags here' })).toThrow(/same as the posted/);
    expect(() => approveEdit(ctx, id, { from, text: '  ' })).toThrow(/empty/);
    const running = ctx.store.insertApproval({ issue_id: id, action: EDIT_ACTION, target: 'CHECKOUT-1', text: 'x', inv_version: 1, hash: 'h', dry_run: 0 });
    expect(() => approveEdit(ctx, id, { from, text: NEW })).toThrow(/still running/);
    ctx.store.finishApproval(running.id, 'refused', {});
    await settle(ctx); // the accepted resend runs in the background (and retries a no-call step): let it finish here
  });

  it('dry run: records it, edits nothing', async () => {
    const { ctx, id, from } = postedIssue(false);
    const calls = fakeClaude(() => []);
    const { approvalId } = approveEdit(ctx, id, { from, text: NEW });
    await settle(ctx);
    expect(calls).toHaveLength(0);
    expect(ctx.store.getApproval(approvalId)!.status).toBe('dry_run');
  });

  it('an edit interrupted by a restart is never retried and leaves the issue alone', () => {
    const { ctx, id } = postedIssue();
    const a = ctx.store.insertApproval({ issue_id: id, action: EDIT_ACTION, target: 'CHECKOUT-1', text: NEW, inv_version: 1, hash: 'h', dry_run: 0, edits_approval_id: 1 });
    ctx.store.claimApproval(a.id);
    recoverApprovals(ctx);
    expect(ctx.store.getApproval(a.id)!.status).toBe('needs_reconciliation');
    expect(ctx.store.getIssue(id)!.state).toBe('done');
    expect(ctx.store.messages('issue', id).at(-1)!.text).toMatch(/interrupted/);
  });
});
