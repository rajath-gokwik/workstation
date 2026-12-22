import { afterEach, describe, expect, it } from 'vitest';
import { setSpawner } from '../server/claude.ts';
import { DEFAULT_CONFIG } from '../server/config.ts';
import { approvalHash, ApprovalError, approve, execute, plannedAction, planSteps } from '../server/executor.ts';
import { fakeClaude, GOOD_RESULT, tmpCtx } from './helpers.ts';

afterEach(() => setSpawner(null));

function readyIssue(result: object = GOOD_RESULT) {
  const ctx = tmpCtx();
  const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'Too many auto refunds' })!;
  ctx.store.transition(id, 'investigating');
  ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(result), inv_version: 1, draft_text: GOOD_RESULT.draft.text });
  return { ctx, id };
}

const body = (text = GOOD_RESULT.draft.text, inv_version = 1) => ({ action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text, inv_version });

describe('executor', () => {
  it('defaults to dry run', () => {
    expect(DEFAULT_CONFIG.executor.live).toBe(false);
  });

  it('dry run records the exact steps and posts nothing', async () => {
    const { ctx, id } = readyIssue();
    const calls = fakeClaude(() => { throw new Error('must not spawn'); });
    const { approvalId } = approve(ctx, id, body('Edited: one8 ran out of stock.'));
    await new Promise((r) => setTimeout(r, 10));
    const a = ctx.store.getApproval(approvalId)!;
    expect(calls).toHaveLength(0);
    expect(a.status).toBe('dry_run');
    expect(a.dry_run).toBe(1);
    const steps = JSON.parse(a.result!).steps;
    expect(steps.map((s: { tool: string }) => s.tool.split('__').pop())).toEqual(['editJiraIssue', 'addCommentToJiraIssue', 'transitionJiraIssue', 'editJiraIssue']);
    expect(steps[1].input.commentBody).toBe('Edited: one8 ran out of stock.');
    const issue = ctx.store.getIssue(id)!;
    expect(issue.state).toBe('approved');
    expect(issue.state_note).toBe('Approved (dry run)');
    expect(ctx.store.messages('issue', id).at(-1)!.text).toMatch(/^Dry run — nothing was posted/);
  });

  it('keeps the draft each approval replaced, so an edit shows apart from a plain approve (twin data)', () => {
    const { ctx, id } = readyIssue();
    fakeClaude(() => { throw new Error('must not spawn'); });
    const a = ctx.store.getApproval(approve(ctx, id, body('Edited: one8 ran out of stock.'), { run: false }).approvalId)!;
    expect(a.draft).toBe(GOOD_RESULT.draft.text);
    expect(a.text).toBe('Edited: one8 ran out of stock.');
  });

  it('refuses to execute when the text changed after approval', async () => {
    const { ctx, id } = readyIssue();
    const issue = ctx.store.getIssue(id)!;
    const planned = plannedAction(issue, ctx.store.result(issue))!;
    const a = ctx.store.insertApproval({ issue_id: id, action: planned.action, target: planned.target, text: issue.draft_text!, inv_version: 1,
      hash: approvalHash({ issue_id: id, action: planned.action, target: planned.target, text: issue.draft_text!, inv_version: 1 }), dry_run: 1 });
    ctx.store.transition(id, 'approved');
    ctx.store.updateIssue(id, { draft_text: 'something else entirely' }); // changed behind the approval's back
    await execute(ctx, a.id);
    expect(ctx.store.getApproval(a.id)!.status).toBe('refused');
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
  });

  it('refuses when the investigation version moved on', async () => {
    const { ctx, id } = readyIssue();
    const issue = ctx.store.getIssue(id)!;
    const a = ctx.store.insertApproval({ issue_id: id, action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: issue.draft_text!, inv_version: 1,
      hash: approvalHash({ issue_id: id, action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: issue.draft_text!, inv_version: 1 }), dry_run: 1 });
    ctx.store.transition(id, 'approved');
    ctx.store.db.prepare('UPDATE issues SET inv_version = 2 WHERE id = ?').run(id);
    await execute(ctx, a.id);
    expect(ctx.store.getApproval(a.id)!.status).toBe('refused');
  });

  it('executes an approval only once', async () => {
    const { ctx, id } = readyIssue();
    const { approvalId } = approve(ctx, id, body());
    await execute(ctx, approvalId); // second attempt: already claimed
    expect(ctx.store.approvals(id)).toHaveLength(1);
    expect(ctx.store.getApproval(approvalId)!.status).toBe('dry_run');
  });

  it('rejects stale or mismatched approvals up front', () => {
    const { ctx, id } = readyIssue();
    expect(() => approve(ctx, id, body(undefined, 0))).toThrow(ApprovalError);
    expect(() => approve(ctx, id, { ...body(), target: 'CHECKOUT-2' })).toThrow(/target/);
    expect(() => approve(ctx, id, body('   '))).toThrow(/empty/);
    approve(ctx, id, body());
    expect(() => approve(ctx, id, body())).toThrow(/not ready/);
  });

  it('plans Slack replies as a real post in the thread (never a draft)', () => {
    expect(planSteps('slack_reply', 'C023MU6TD50:1764432000.000100', 'hi')).toEqual([
      { what: 'Post the reply in the thread', tool: 'mcp__claude_ai_Slack__slack_send_message', input: { channel_id: 'C023MU6TD50', thread_ts: '1764432000.000100', message: 'hi' } },
    ]);
  });
});

describe('Not an Issue close (Production Bug working as designed, CHECKOUT-30657)', () => {
  it('goes straight to Not an Issue with resolution Not an Issue, and the card says so', async () => {
    const { verificationPasses, plannedAction } = await import('../server/executor.ts');
    const steps = planSteps('jira_comment_close_not_an_issue', 'CHECKOUT-30657', 'Working as designed.');
    expect(steps.map((s) => s.what)).toEqual(['Assign to me', 'Add the comment', 'Move to Not an Issue', 'Set resolution: Not an Issue']);
    expect(steps[2].route).toEqual(['Not an Issue']);
    expect(steps[3].input).toMatchObject({ fields: { resolution: { id: '10011' } } });
    const v = { commentFound: true, status: 'Not an Issue', closed: true, resolution: 'Not an Issue' };
    expect(verificationPasses('jira_comment_close_not_an_issue', v)).toBe(true);
    expect(verificationPasses('jira_comment_close_not_an_issue', { ...v, resolution: 'Information Added' })).toBe(false);
    const issue = { source: 'jira', external_id: 'CHECKOUT-30657' } as never;
    const r = { draft: { channel: 'jira', target: 'CHECKOUT-30657', text: 'x' }, recommended_action: 'reply_and_close_sr', resolution: 'not_an_issue' } as never;
    expect(plannedAction(issue, r)).toMatchObject({ action: 'jira_comment_close_not_an_issue', note: 'Comment on CHECKOUT-30657, then close as Not an Issue (resolution Not an Issue)' });
  });
});

describe('3rd Party Issue close', () => {
  it('closes as Not an Issue with resolution 3rd Party Issue, and the read-back must find that resolution', async () => {
    const { verificationPasses } = await import('../server/executor.ts');
    const steps = planSteps('jira_comment_close_third_party', 'CHECKOUT-30598', 'Nector timed out.');
    expect(steps.map((s) => s.what)).toEqual(['Assign to me', 'Add the comment', 'Move to Not an Issue', 'Set resolution: 3rd Party Issue']);
    expect(steps[3].input).toMatchObject({ fields: { resolution: { id: '10104' } } });
    const v = { commentFound: true, status: 'Not an Issue', closed: true, resolution: '3rd Party Issue' };
    expect(verificationPasses('jira_comment_close_third_party', v)).toBe(true);
    expect(verificationPasses('jira_comment_close_third_party', { ...v, resolution: 'Leading Indicators' })).toBe(false);
    // the resolution is part of the approval hash (through the action)
    const base = { issue_id: 4, target: 'CHECKOUT-30598', text: 'x', inv_version: 1 };
    expect(approvalHash({ ...base, action: 'jira_comment_close_third_party' })).not.toBe(approvalHash({ ...base, action: 'jira_comment_close_alert' }));
  });
});

describe('a run that made no call says why (#70)', () => {
  it('names a KwikScout server that failed to connect', async () => {
    const { connectorOf, noCallDetail } = await import('../server/executor.ts');
    expect(connectorOf('mcp__plugin_kwikscout_kwik-db__run_query')).toBe('plugin:kwikscout:kwik-db');
    expect(connectorOf('mcp__claude_ai_Atlassian__getJiraIssue')).toBe('claude.ai Atlassian');
    expect(noCallDetail('plugin:kwikscout:kwik-db', 'failed', null)).toBe('no tool call made (plugin:kwikscout:kwik-db is failed: the KwikScout backend is unreachable — use another source for now)');
    expect(noCallDetail('claude.ai Atlassian', 'pending', null)).toBe('no tool call made (connector still connecting)');
    expect(noCallDetail(null, undefined, null)).toBe('no tool call made');
  });
});
