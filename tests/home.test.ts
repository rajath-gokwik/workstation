import { describe, expect, it } from 'vitest';
import { homeRows, type HomeSession } from '../server/home.ts';

const sess = (o: Partial<HomeSession>): HomeSession => ({
  id: 1, name: 'task', href: '#/sessions/1', pinned: false, owner_issue: null, done: false, status: 'running', claude: 'working',
  activity_at: 1_800_000_000, turn_at: null, updated_at: '2026-12-01T00:00:00Z', gate: null, prs: [], test: null, reviews: [], ...o,
});

describe('Home', () => {
  it('one row per item that needs you, newest first, each linking to its owning page', () => {
    const rows = homeRows({
      issues: [
        { id: 5, root: 5, key: 'CHECKOUT-5', title: 'coupon', state: 'ready', state_note: null, updated_at: '2026-12-10T09:00:00Z', since: '2026-12-10T09:00:00Z', session: null },
        { id: 6, root: 5, key: 'FIRE 10:00', title: 'member', state: 'waiting', state_note: null, updated_at: '2026-12-10T09:30:00Z', since: '2026-12-10T09:30:00Z', session: null },
        { id: 7, root: 7, key: 'CHECKOUT-7', title: 'stuck', state: 'investigating', state_note: 'n', updated_at: '2026-12-10T08:00:00Z', since: '2026-12-10T08:00:00Z', session: { status: 'idle' } },
      ],
      sessions: [
        sess({ id: 1, claude: 'asking', gate: { tool: 'Bash', input: { command: 'gh pr comment 3 --body hi' }, reason: 'gh writes', decision: 'ask', at: '2026-12-10T10:00:00Z' } }),
        sess({ id: 2, name: 'pr task', prs: [{ url: 'https://github.com/GoKwik/api/pull/9', title: null, state: 'OPEN', draft: false, checks: { pass: 1, fail: 2, pending: 0, base: 0 }, review: null, checked_at: '2026-12-10T07:00:00Z', error: null }] }),
        sess({ id: 3, name: 'tested', test: { state: 'failed', started_at: '2026-12-10T06:00:00Z', steps: [{ name: 'deploy', ok: true, note: null }, { name: 'order', ok: false, note: null }], report: null, gif: null, screenshots: [] } }),
        sess({ id: 4, name: 'idle task', claude: 'idle', activity_at: Date.parse('2026-12-10T05:00:00Z') / 1000 }),
        sess({ id: 5, name: 'done', claude: 'idle', done: true }),
        sess({ id: 6, name: 'stopped', status: 'stopped', claude: null }),
      ],
      reviewRequests: [{ url: 'https://github.com/GoKwik/web/pull/1', title: 'feat', updated_at: '2026-12-10T04:00:00Z' }],
      machine: { flags: [{ key: 'pressure', text: 'Memory pressure yellow', since: '2026-12-10T03:00:00Z' }] },
    });
    expect(rows.map((r) => [r.kind, r.title, r.href])).toEqual([
      ['gate', 'task wants to run gh pr comment 3 --body hi', '#/sessions/1'],
      ['reply', 'CHECKOUT-5 reply ready', '#/issues/5'],
      ['waiting', 'CHECKOUT-7 is waiting for you', '#/issues/7'],
      ['ci', 'api #9 checks failing', '#/sessions/1'],
      ['test', 'tested: test failed at order', '#/sessions/1'],
      ['waiting', 'idle task is waiting for you', '#/sessions/1'],
      ['review', 'web #1: review requested', '#/reviews'],
      ['machine', 'Memory pressure yellow', '#/machine'],
    ]);
  });

  it('a question dialog shows its question and opens the session to answer it (no Allow/Deny)', () => {
    const q = { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which branch?', options: [{ label: 'main' }] }] }, reason: '', decision: 'question' as const, at: '2026-12-10T10:00:00Z' };
    const [r] = homeRows({ issues: [], sessions: [sess({ claude: 'asking', gate: q })], reviewRequests: [], machine: { flags: [] } });
    expect([r.kind, r.title, r.terminal]).toEqual(['gate', 'task asks: Which branch?', null]);
  });

  it('several review requests fold into one row that opens the review queue (#89)', () => {
    const rr = (n: number) => ({ url: `https://github.com/GoKwik/api/pull/${n}`, title: 't', updated_at: `2026-12-10T0${n}:00:00Z` });
    const rows = homeRows({ issues: [], sessions: [], reviewRequests: [rr(1), rr(2), rr(3)], machine: { flags: [] } } as never);
    expect(rows.map((r) => [r.title, r.sub, r.href])).toEqual([['3 review requests', 'api #1, api #2, api #3', '#/reviews']]);
  });

  it('folds ready replies into one row; the Maintainer can wait for you; machine rows only under pressure; ages never fall back to 1970 (10 Dec)', () => {
    const issue = (id: number, at: string) => ({ id, root: id, key: `CHECKOUT-${id}`, title: `t${id}`, state: 'ready', state_note: null, updated_at: at, since: at, session: null });
    const review = { pr: 'https://github.com/GoKwik/api/pull/1565', verdict: 'COMMENT', summary: '', findings: [], head: null, posted: null, proposed: true } as unknown as HomeSession['reviews'][number];
    const rows = homeRows({
      issues: [issue(1, '2026-12-01T00:00:00Z'), issue(2, '2026-12-05T00:00:00Z'), { ...issue(3, '2026-12-06T00:00:00Z'), state: 'failed' }],
      sessions: [
        sess({ id: 9, pinned: true, href: '#/dev', claude: 'idle', turn_at: '2026-12-09T10:00:00Z' }),
        sess({ id: 8, name: 'Review api#1565', status: 'stopped', claude: null, activity_at: null, updated_at: '2026-12-10T09:00:00Z', reviews: [review] }),
      ],
      reviewRequests: [],
      machine: { flags: [{ key: 'app:Chrome', text: 'Chrome is using 4 GB', since: '2026-12-10T03:00:00Z' }, { key: 'cap', text: '10 live sessions', since: '2026-12-10T02:00:00Z' }] },
    });
    expect(rows.map((r) => [r.kind, r.title, r.at])).toEqual([
      ['review', 'api #1565: review ready to post', '2026-12-10T09:00:00Z'],
      ['machine', '10 live sessions', '2026-12-10T02:00:00Z'],
      ['waiting', 'Maintainer is waiting for you', '2026-12-09T10:00:00Z'],
      ['reply', 'CHECKOUT-3 investigation failed', '2026-12-06T00:00:00Z'],
      ['reply', '2 replies ready', '2026-12-01T00:00:00Z'],
    ]);
  });
  it('a multi-PR review row says how many of its PRs are still to post (PM #25)', () => {
    const pr = (n: number, posted: boolean) => ({ pr: `https://github.com/GoKwik/api/pull/${n}`, verdict: 'APPROVE', summary: 's', findings: [], head: null, proposed: true, posted: posted ? { at: 'x' } : null }) as never;
    const [row] = homeRows({ issues: [], sessions: [sess({ reviews: [pr(1, true), pr(2, false), pr(3, true)] })], reviewRequests: [], machine: { flags: [] } });
    expect(row.title).toBe('api #2: 1 of 3 reviews to post');
  });
  it('"replies ready" names the draft whose ticket came in first, with that age (as Issues shows it)', () => {
    const r = (id: number, since: string, updated_at: string) => ({ id, root: id, key: `CHECKOUT-${id}`, title: `t${id}`, state: 'ready', state_note: null, updated_at, since, session: null });
    const [row] = homeRows({ issues: [r(1, '2026-12-08T00:00:00Z', '2026-12-01T00:00:00Z'), r(2, '2026-12-03T00:00:00Z', '2026-12-09T00:00:00Z')], sessions: [], reviewRequests: [], machine: { flags: [] } });
    expect([row.sub, row.at]).toEqual(['Oldest: CHECKOUT-2 t2', '2026-12-03T00:00:00Z']);
  });

  it('ready replies count once per incident, as Issues lists them (PM #29)', () => {
    const r = (id: number, root: number) => ({ id, root, key: `CHECKOUT-${id}`, title: `t${id}`, state: 'ready', state_note: null, updated_at: '2026-12-01T00:00:00Z', since: '2026-12-01T00:00:00Z', session: null });
    expect(homeRows({ issues: [r(1, 1), r(2, 1), r(3, 3)], sessions: [], reviewRequests: [], machine: { flags: [] } }).map((x) => x.title)).toEqual(['2 replies ready']);
    expect(homeRows({ issues: [r(1, 1), r(2, 1)], sessions: [], reviewRequests: [], machine: { flags: [] } }).map((x) => x.title)).toEqual(['CHECKOUT-1 reply ready']);
  });
});
