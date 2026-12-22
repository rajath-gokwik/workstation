// Startup recovery: stop orphaned headless claude runs (collector, executor) from a previous instance and settle
// approvals that were mid-flight. Sessions live in tmux and need no recovery.
import { EDIT_ACTION } from './commentEdit.ts';
import { msg } from './messages.ts';
import { execFileSync } from 'node:child_process';
import { bus } from './events.ts';
import { execute } from './executor.ts';
import type { Ctx } from './runs.ts';

export interface ProcOps {
  alive(pid: number): boolean;
  isClaude(pid: number): boolean;
  kill(pid: number, signal: NodeJS.Signals): void;
}

export const realProcOps: ProcOps = {
  alive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
  isClaude: (pid) => {
    try { return /\bclaude\b.*(^|\s)-p(\s|$)/.test(execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })); } catch { return false; }
  },
  kill: (pid, signal) => { try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* gone */ } } },
};

/** Kills claude process groups left running by an earlier instance and marks their runs interrupted. */
export async function reapOrphanRuns(ctx: Ctx, ops: ProcOps = realProcOps): Promise<number> {
  let n = 0;
  for (const run of ctx.store.staleRunningRuns(ctx.instanceId)) {
    if (run.pid && ops.alive(run.pid) && ops.isClaude(run.pid)) {
      ops.kill(run.pid, 'SIGTERM');
      for (let i = 0; i < 50 && ops.alive(run.pid); i++) await new Promise((r) => setTimeout(r, 100));
      if (ops.alive(run.pid)) ops.kill(run.pid, 'SIGKILL');
      ctx.log(`stopped orphaned ${run.kind} run ${run.id} (pid ${run.pid})`);
    }
    ctx.store.markRunInterrupted(run.id);
    n++;
  }
  return n;
}

/**
 * Approvals left mid-flight by a crash or restart:
 * - pending (approved, executor never started) → resume; the hash check still applies.
 * - executing (we can't know what reached Jira/Slack) → needs_reconciliation, never retried automatically.
 */
export function recoverApprovals(ctx: Ctx): { resumed: number[]; reconcile: number[] } {
  const { store } = ctx;
  const reconcile: number[] = [];
  for (const a of store.approvalsByStatus('executing')) {
    store.finishApproval(a.id, 'needs_reconciliation', { reason: 'the server stopped while this action was executing' });
    const issue = store.getIssue(a.issue_id);
    if (a.action === EDIT_ACTION) {
      // A comment edit doesn't move the issue; say so in its thread instead.
      store.addMessage('issue', a.issue_id, 'system', msg('edit.interrupted', { key: a.target }));
      bus.publish({ type: 'issue', id: a.issue_id });
    } else if (issue?.state === 'approved') {
      store.transition(issue.id, 'needs_reconciliation', 'The executor was interrupted mid-action. Check Jira/Slack by hand, then mark it done or send it back to ready.');
      bus.publish({ type: 'issue', id: issue.id });
    }
    reconcile.push(a.id);
  }
  const resumed: number[] = [];
  for (const a of store.approvalsByStatus('pending')) {
    resumed.push(a.id);
    void execute(ctx, a.id).catch((e) => ctx.log(`resumed approval ${a.id} crashed: ${(e as Error).message}`));
  }
  return { resumed, reconcile };
}

export async function recoverOnStartup(ctx: Ctx, ops: ProcOps = realProcOps): Promise<void> {
  const reaped = await reapOrphanRuns(ctx, ops);
  const { resumed, reconcile } = recoverApprovals(ctx);
  if (reaped || resumed.length || reconcile.length) {
    ctx.log(`recovery: ${reaped} stale run(s) closed, ${resumed.length} approval(s) resumed, ${reconcile.length} need reconciliation`);
  }
}
