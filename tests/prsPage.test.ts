import { afterEach, describe, expect, it } from 'vitest';
import { parseTickets, PrsPage, readWithRetry, reviewJql, type Ticket } from '../server/prsPage.ts';
import { setGhExec } from '../server/github.ts';
import type { TerminalRow } from '../server/terminals/service.ts';

const url = (n: number) => `https://github.com/GoKwik/repo/pull/${n}`;
const hit = (n: number, title: string, author = 'me') =>
  ({ url: url(n), title, state: 'open', isDraft: false, updatedAt: `2026-12-0${n % 9 + 1}T10:00:00Z`, number: n, repository: { name: 'repo' }, author: { login: author } });

/** gh fake: my PRs 1 (CI failing) and 2; ticket CHECKOUT-10 → PR 3 by pat; PR 9 added by hand; PR 8 merged. */
function fakeGh(calls: string[][]) {
  setGhExec(async (args) => {
    calls.push(args);
    if (args[0] === 'search' && args.includes('--author=@me')) return { code: 0, stdout: JSON.stringify([hit(1, 'mine one'), hit(2, 'mine two')]), stderr: '' };
    if (args[0] === 'search' && args[2] === 'CHECKOUT-10') return { code: 0, stdout: JSON.stringify([hit(3, 'CHECKOUT-10: fix', 'pat')]), stderr: '' };
    if (args[0] === 'search') return { code: 0, stdout: '[]', stderr: '' };
    const n = Number(String(args[2]).split('/').pop());
    const state = n === 8 ? 'MERGED' : 'OPEN';
    const rollup = n === 1 ? [{ conclusion: 'FAILURE' }] : [{ conclusion: 'SUCCESS' }];
    return { code: 0, stdout: JSON.stringify({ title: `PR ${n}`, state, isDraft: n === 9, reviewDecision: null, statusCheckRollup: rollup, author: { login: `dev${n}`, name: `Dev ${n}` } }), stderr: '' };
  });
}

function memStore() {
  const m = new Map<string, unknown>();
  return { getMeta: <T,>(k: string) => (m.get(k) as T | undefined) ?? null, setMeta: (k: string, v: unknown) => { m.set(k, v); } };
}

const board: Ticket[] = [{ key: 'CHECKOUT-10', summary: 'Gift fix', reporter: 'Dev A', status: 'Code Review' }, { key: 'CHECKOUT-11', summary: 'Build', reporter: 'Dev B', status: 'Code Review' }, { key: 'CHECKOUT-13', summary: 'Zero value', reporter: 'PM', status: 'Code Review', prs: [url(6)] }];

afterEach(() => setGhExec(null));

describe('PRs & reviews page', () => {
  it('my PRs needs-me first; reviews from the board with each ticket\'s PRs, dev and review session; adds and links', async () => {
    const calls: string[][] = [];
    fakeGh(calls);
    const jqls: string[] = [];
    const review = { id: 5, name: 'Review repo#3', prs_json: JSON.stringify([url(3)]), review_json: JSON.stringify({ pr: url(3), proposed: true, posted: null }) } as TerminalRow;
    const p = new PrsPage(memStore(), () => [review]);
    p.readBoard = async (jql) => { jqls.push(jql); return board; };
    expect(p.data()).toEqual({ mine: [], reviews: [], read_at: null, board_error: null }); // nothing read yet: empty, never blocking
    await p.refresh();
    const d = p.view();
    expect(d.mine.map((r) => [r.number, r.checks?.fail])).toEqual([[1, 1], [2, 0]]);
    expect(d.reviews.map((r) => [r.key, r.dev, r.prs.map((x) => x.number), r.session?.review ?? null])).toEqual([['CHECKOUT-10', 'pat', [3], 'proposed'], ['CHECKOUT-11', 'Dev B', [], null], ['CHECKOUT-13', 'Dev 6', [6], null]]);
    expect(d.reviews[0].session).toMatchObject({ toPost: 1, total: 1 }); // the row reads "ready to post", as Home (PM #33)
    expect(jqls[0]).toBe('project = CHECKOUT AND sprint in openSprints() AND status = "Code Review" AND assignee = currentUser()');

    // Add a PR and a ticket key; link a PR to the ticket with none; a merged added PR drops off.
    p.add(url(9)); p.add('12'); p.add(url(8));
    p.link('CHECKOUT-11', url(7));
    expect(() => p.add('not a ref')).toThrow();
    await p.refresh();
    expect(jqls[1]).toContain('OR key in (CHECKOUT-12)');
    const e = p.view();
    expect(e.reviews.find((r) => r.key === 'CHECKOUT-11')!.prs.map((x) => x.number)).toEqual([7]);
    expect(e.reviews.find((r) => r.added === url(9))).toMatchObject({ key: null, prs: [{ number: 9, draft: true }] });
    expect(e.reviews.some((r) => r.added === url(8))).toBe(false);
    expect(e.reviews.find((r) => r.key === 'CHECKOUT-12')).toMatchObject({ title: 'Reading Jira…', added: 'CHECKOUT-12' });
    p.remove(url(9));
    expect(p.view().reviews.some((r) => r.added === url(9))).toBe(false);
  });

  it('an open review session whose PR is on no board ticket still gets a row (PM #17); a done one does not', async () => {
    fakeGh([]);
    const sess = (id: number, n: number, done = 0) => ({ id, name: `Review ${n}`, done, prs_json: JSON.stringify([url(n)]), review_json: JSON.stringify({ pr: url(n), proposed: true, posted: null, author: 'sathwik' }) }) as unknown as TerminalRow;
    const p = new PrsPage(memStore(), () => [sess(7, 1565), sess(8, 1566, 1)]);
    p.readBoard = async () => board;
    await p.refresh();
    const r = p.view().reviews.filter((x) => !x.key);
    expect(r.map((x) => [x.prs[0].number, x.dev, x.session?.id])).toEqual([[1565, 'sathwik', 7]]);
  });

  it("that row shows the session's live PR title and CI, not the session name", async () => {
    fakeGh([]);
    const t = { id: 7, name: 'Old name', done: 0, prs_json: JSON.stringify([url(1565)]), review_json: JSON.stringify({ pr: url(1565), proposed: true, posted: null, author: 'sathwik' }) } as unknown as TerminalRow;
    const live = { url: url(1565), title: 'new title', state: 'OPEN', draft: false, checks: { pass: 8, fail: 0, pending: 0, base: 0 }, review: 'REVIEW_REQUIRED', checked_at: 'x', error: null } as const;
    const p = new PrsPage(memStore(), () => [t], () => [live]);
    p.readBoard = async () => board;
    await p.refresh();
    expect(p.view().reviews.find((x) => !x.key)!.prs[0]).toMatchObject({ title: 'new title', checks: { pass: 8 }, review: 'REVIEW_REQUIRED' });
  });

  it('a session row takes its ticket key from the PR title, so the Ticket column links it', async () => {
    fakeGh([]);
    const t = { id: 9, name: 'n', done: 0, jira_key: null, prs_json: JSON.stringify([url(1729)]), review_json: JSON.stringify({ pr: url(1729), proposed: true, posted: null, author: 'rishabh' }) } as unknown as TerminalRow;
    const live = { url: url(1729), title: 'feat(order-cancel): accept optional customer_id (CHECKOUT-30708)', state: 'OPEN', draft: false, checks: { pass: 7, fail: 0, pending: 0, base: 0 }, review: 'APPROVED', checked_at: 'x', error: null } as const;
    const p = new PrsPage(memStore(), () => [t], () => [live]);
    p.readBoard = async () => board;
    await p.refresh();
    expect(p.view().reviews.find((x) => x.session?.id === 9)!.key).toBe('CHECKOUT-30708');
  });

  it("an open review session's ticket joins the board read, so its row gets status and release", async () => {
    fakeGh([]);
    const t = { id: 9, name: 'n', done: 0, jira_key: 'CHECKOUT-30708', prs_json: '[]', review_json: '[]' } as unknown as TerminalRow;
    const p = new PrsPage(memStore(), () => [t]);
    const jqls: string[] = [];
    p.readBoard = async (jql) => { jqls.push(jql); return board; };
    await p.refresh();
    expect(jqls[0]).toContain('OR key in (CHECKOUT-30708)');
    // Read only for a session that already has a row under its board ticket: not listed twice.
    const pr = url(5);
    const sess = { id: 4, name: 'n', done: 0, jira_key: 'CHECKOUT-9', prs_json: JSON.stringify([pr]), review_json: JSON.stringify([{ pr, proposed: true }]) } as unknown as TerminalRow;
    const q = new PrsPage(memStore(), () => [sess]);
    fakeGh([]);
    q.readBoard = async () => [{ key: 'CHECKOUT-8', summary: 'board', reporter: 'r', status: 'Code Review', prs: [pr] }, { key: 'CHECKOUT-9', summary: 'old', reporter: 'r', status: 'Done', prs: [pr] }];
    await q.refresh();
    expect(q.view().reviews.map((r) => r.key)).toEqual(['CHECKOUT-8']);
  });

  it('a failed board read keeps the last tickets and says why', async () => {
    fakeGh([]);
    const p = new PrsPage(memStore(), () => []);
    p.readBoard = async () => board;
    await p.refresh();
    p.readBoard = async () => { throw new Error('Claude 5-hour usage is at 95%'); };
    await p.refresh();
    expect(p.view()).toMatchObject({ board_error: 'Claude 5-hour usage is at 95%' });
    expect(p.view().reviews.filter((r) => r.key)).toHaveLength(3); // the board tickets kept
  });

  it('reads tickets from the Jira connector result', () => {
    const content = [{ type: 'text', text: JSON.stringify({ issues: { nodes: [{ key: 'CHECKOUT-1', fields: { summary: 's', status: { name: 'Code Review' }, reporter: { displayName: 'A' } } }] } }) }];
    expect(parseTickets(content)).toEqual([{ key: 'CHECKOUT-1', summary: 's', reporter: 'A', status: 'Code Review', prs: [], last_comment: null, release: null }]);
    // A dev pastes the PR in a comment: it is the ticket's PR, and its author is the dev.
    const withPr = [{ type: 'text', text: JSON.stringify({ issues: [{ key: 'CHECKOUT-2', fields: { summary: 's', comment: { comments: [{ body: 'core-api PR : (https://github.com/GoKwik/api.getkwik.co/pull/1565 )' }] } } }] }) }];
    expect(parseTickets(withPr)[0].prs).toEqual(['https://github.com/GoKwik/api.getkwik.co/pull/1565']);
    // The newest comment, for the watcher-off status check (PM #23).
    const two = [{ type: 'text', text: JSON.stringify({ issues: { nodes: [{ key: 'CHECKOUT-3', fields: { comment: { comments: [
      { body: 'old', created: '2026-12-10T10:00:00.000+0530', author: { accountId: 'a1', displayName: 'Old' } },
      { body: 'please check again', created: '2026-12-11T10:00:00.000+0530', author: { accountId: 'a2', displayName: 'Deepak' } }] } } }] } }) }];
    // The release: the ticket's Fix version.
    const fv = [{ type: 'text', text: JSON.stringify({ issues: { nodes: [{ key: 'CHECKOUT-4', fields: { fixVersions: [{ name: 'Release 23.12.2026', releaseDate: '2026-12-23', released: false }] } }] } }) }];
    expect(parseTickets(fv)[0].release).toEqual({ name: 'Release 23.12.2026', date: '2026-12-23', released: false });
    expect(parseTickets(two)[0].release).toBeNull();
    expect(parseTickets(two)[0].last_comment).toEqual({ author_id: 'a2', author: 'Deepak', created: '2026-12-11T10:00:00.000+0530', text: 'please check again' });
    expect(reviewJql(['CHECKOUT-5'])).toContain('OR key in (CHECKOUT-5)');
  });
});

describe('board read retry (PM #18)', () => {
  it('a run that never called the search is tried once more; a search that failed is not', async () => {
    let n = 0;
    const t: Ticket[] = [{ key: 'K-1', summary: 's', reporter: 'r', status: 'New' }];
    expect(await readWithRetry(async () => (++n === 1 ? { out: null, called: false } : { out: t, called: true }), 1)).toEqual(t);
    expect(n).toBe(2);
    n = 0;
    await expect(readWithRetry(async () => { n++; return { out: null, called: true, error: 'auth' }; }, 1)).rejects.toThrow('auth');
    expect(n).toBe(1);
  });
});

describe('board prompt fields', () => {
  it('the status check asks Jira for status only', async () => {
    const { boardPrompt } = await import('../server/prompts.ts');
    expect(boardPrompt('site', 'key in (K-1)', ['status'])).toContain('fields ["status"]');
    expect(boardPrompt('site', 'x')).toContain('"description","comment"');
  });
});

describe('a failing read does not start another board run on every poll', () => {
  it('waits out the board run, and polls inside maxAge after a failed read start nothing', async () => {
    setGhExec(async () => { throw new Error('spawn gh ENOENT'); });
    let runs = 0, inFlight = 0, peak = 0;
    const p = new PrsPage(memStore(), () => []);
    p.readBoard = async () => { runs++; peak = Math.max(peak, ++inFlight); await new Promise((ok) => setTimeout(ok, 20)); inFlight--; return board; };
    p.data();
    for (let i = 0; i < 5; i++) { await new Promise((ok) => setTimeout(ok, 5)); p.data(); }
    await new Promise((ok) => setTimeout(ok, 60));
    p.data();
    expect(runs).toBe(1);
    expect(peak).toBe(1);
    p.data(true); // Refresh still reads now
    await new Promise((ok) => setTimeout(ok, 40));
    expect(runs).toBe(2);
  });
});
