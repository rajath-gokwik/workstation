import { afterEach, describe, expect, it } from 'vitest';
import { liveRunCount, runClaude, setSpawner, stopAllRuns } from '../server/claude.ts';
import { recoverApprovals } from '../server/recovery.ts';
import { approvalHash } from '../server/executor.ts';
import { TransitionError } from '../server/store.ts';
import { READ_ONLY_FLAGS } from '../server/toolPolicy.ts';
import { fakeClaude, GOOD_RESULT, init, SAFE_TOOLS, tmpCtx } from './helpers.ts';

afterEach(() => setSpawner(null));

const item = (n: number) => ({ source: 'jira' as const, external_id: `CHECKOUT-${n}`, title: `T${n}` });

describe('process registry', () => {
  it('stops and awaits every running claude process', async () => {
    const calls = fakeClaude(() => [init(SAFE_TOOLS)], { hang: true });
    const p = runClaude({ bin: 'claude', cwd: '/', prompt: 'x', model: null, maxTurns: 1, timeoutSec: 30, tools: READ_ONLY_FLAGS });
    await new Promise((r) => setTimeout(r, 10));
    expect(liveRunCount()).toBe(1);
    await stopAllRuns();
    expect(calls.kills).toContain('SIGTERM');
    expect(liveRunCount()).toBe(0);
    expect((await p).ok).toBe(false);
  });
});
describe('approval recovery', () => {
  function approved(status: 'pending' | 'executing') {
    const ctx = tmpCtx();
    const id = ctx.store.insertIssue(item(1))!;
    ctx.store.transition(id, 'investigating');
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(GOOD_RESULT), inv_version: 1, draft_text: GOOD_RESULT.draft.text });
    const h = { issue_id: id, action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: GOOD_RESULT.draft.text, inv_version: 1 };
    const a = ctx.store.insertApproval({ ...h, hash: approvalHash(h), dry_run: 1 });
    ctx.store.transition(id, 'approved');
    if (status === 'executing') ctx.store.claimApproval(a.id);
    return { ctx, id, a };
  }

  it('resumes pending approvals (still hash-checked)', async () => {
    const { ctx, a } = approved('pending');
    const calls = fakeClaude(() => { throw new Error('dry run must not spawn'); });
    expect(recoverApprovals(ctx).resumed).toEqual([a.id]);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(0);
    expect(ctx.store.getApproval(a.id)!.status).toBe('dry_run');
  });

  it('flags executing approvals for reconciliation and never retries them', async () => {
    const { ctx, id, a } = approved('executing');
    expect(recoverApprovals(ctx).reconcile).toEqual([a.id]);
    expect(ctx.store.getApproval(a.id)!.status).toBe('needs_reconciliation');
    expect(ctx.store.getIssue(id)!.state).toBe('needs_reconciliation');
    expect(recoverApprovals(ctx)).toEqual({ resumed: [], reconcile: [] });
    expect(() => ctx.store.transition(id, 'approved')).toThrow(TransitionError);
    expect(ctx.store.transition(id, 'done').state).toBe('done');
  });
});
