import { describe, expect, it } from 'vitest';
import { issueKey, TransitionError } from '../server/store.ts';
import { canTransition } from '../server/states.ts';
import { tmpCtx } from './helpers.ts';

const item = { source: 'jira' as const, external_id: 'CHECKOUT-1', title: 'Too many auto refunds' };

describe('store dedupe', () => {
  it('builds unique keys per source', () => {
    expect(issueKey('jira', 'CHECKOUT-9')).toBe('jira:CHECKOUT-9');
    expect(issueKey('health', '1764432000.123456')).toBe('slack:C04NYQ2GL4R:1764432000.123456');
    expect(issueKey('fire', '1764432000.123456')).toBe('slack:C023MU6TD50:1764432000.123456');
  });

  it('inserts an item once and ignores duplicates', () => {
    const { store } = tmpCtx();
    expect(store.insertIssue(item)).toBeTypeOf('number');
    expect(store.insertIssue({ ...item, title: 'changed' })).toBeNull();
    expect(store.listIssues()).toHaveLength(1);
    expect(store.listIssues()[0].title).toBe('Too many auto refunds');
  });

  it('enforces uniqueness at the database level', () => {
    const { store } = tmpCtx();
    store.insertIssue(item);
    const raw = "INSERT INTO issues (ukey, source, external_id, title, seen_at, updated_at, state) VALUES ('jira:CHECKOUT-1','jira','CHECKOUT-1','x','t','t','new')";
    expect(() => store.db.exec(raw)).toThrow(/UNIQUE/);
  });

  it('keeps the same ts in different channels apart', () => {
    const { store } = tmpCtx();
    expect(store.insertIssue({ source: 'health', external_id: '1764432000.000100', title: 'a' })).not.toBeNull();
    expect(store.insertIssue({ source: 'fire', external_id: '1764432000.000100', title: 'b' })).not.toBeNull();
  });
});

describe('state transitions', () => {
  it('follows the lifecycle', () => {
    const { store } = tmpCtx();
    const id = store.insertIssue(item)!;
    for (const to of ['investigating', 'ready', 'approved', 'done'] as const) expect(store.transition(id, to).state).toBe(to);
  });

  it('rejects illegal moves and leaves the state unchanged', () => {
    const { store } = tmpCtx();
    const id = store.insertIssue(item)!;
    expect(() => store.transition(id, 'approved')).toThrow(TransitionError);
    expect(() => store.transition(id, 'partial')).toThrow(TransitionError);
    expect(store.getIssue(id)!.state).toBe('new');
  });

  it('only approves from ready', () => {
    expect(canTransition('ready', 'approved')).toBe(true);
    for (const s of ['new', 'investigating', 'waiting', 'failed', 'not_ours', 'done'] as const) expect(canTransition(s, 'approved')).toBe(false);
    expect(canTransition('not_ours', 'new')).toBe(true); // Put back (2 Dec)
  });

});

describe('console share of the 7-day window', () => {
  it('counts only runs since the window reset, never more than the whole window (5 Dec: read 81% at 26%)', () => {
    const ctx = tmpCtx();
    const run = (daysAgo: number, before: number, after: number) => {
      const id = ctx.store.startRun({ kind: 'executor', five_hour_before: null, seven_day_before: before });
      ctx.store.db.prepare('UPDATE runs SET started_at = ?, seven_day_after = ? WHERE id = ?').run(new Date(Date.now() - daysAgo * 864e5).toISOString(), after, id);
    };
    run(5, 0.2, 0.75); // before the reset
    run(1, 0.1, 0.2);
    run(0.5, 0.2, 0.3);
    expect(ctx.store.consoleSevenDayShare()).toBeCloseTo(0.75); // no usage info: rolling 7 days
    const resetsAt = Math.floor((Date.now() + 4 * 864e5) / 1000); // window began 3 days ago
    ctx.store.setMeta('usage', { five_hour: null, seven_day: { utilization: 0.26, resetsAt }, updatedAt: null });
    expect(ctx.store.consoleSevenDayShare()).toBeCloseTo(0.2);
    ctx.store.setMeta('usage', { five_hour: null, seven_day: { utilization: 0.15, resetsAt }, updatedAt: null });
    expect(ctx.store.consoleSevenDayShare()).toBeCloseTo(0.15);
  });
});
