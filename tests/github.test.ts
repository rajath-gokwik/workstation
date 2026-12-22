import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { approve, execute, finishApproval, plannedAction } from '../server/executor.ts';
import { ghSteps, linkName, linkUrl, parseGithubLink, setGhExec, type GhExec } from '../server/github.ts';
import { LEFT_LINK, Links } from '../server/links.ts';
import { issueInstructions, issueWrapupPrompt } from '../server/sessions/prompts.ts';
import { Store } from '../server/store.ts';
import { Investigator } from '../server/investigator.ts';
import { Watcher } from '../server/watcher.ts';
import { setSpawner } from '../server/claude.ts';
import { GOOD_RESULT, tmpCtx } from './helpers.ts';

afterEach(() => { setGhExec(null); setSpawner(null); });

const REPO = 'GoKwik/security-vulnerabilities';
const LINK = `https://github.com/${REPO}/issues?q=is%3Aissue+state%3Aopen++label%3Arepo%3Aapi.getkwik.co`;
const gi = (n: number, state = 'OPEN') => ({ number: n, title: `Finding ${n}`, url: `https://github.com/${REPO}/issues/${n}`, state, createdAt: '2026-11-20T00:00:00Z', labels: [{ name: 'sev:high' }], body: `body ${n}` });

/** A fake gh: `issue list` returns `issues()`; every call is recorded (args + stdin). */
function fakeGh(issues: () => object[], more: (args: string[], stdin?: string) => { code: number; stdout: string; stderr: string } | null = () => null) {
  const calls: { args: string[]; stdin?: string }[] = [];
  const exec: GhExec = async (args, stdin) => {
    calls.push({ args, stdin });
    const m = more(args, stdin);
    if (m) return m;
    if (args[0] === 'issue' && args[1] === 'list') return { code: 0, stdout: JSON.stringify(issues()), stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected gh ${args.join(' ')}` };
  };
  setGhExec(exec);
  return calls;
}

describe('GitHub links', () => {
  it('reads a search link, a repo issues page and one issue; refuses anything else', () => {
    expect(parseGithubLink(LINK)).toEqual({ repo: REPO, query: 'is:issue state:open label:repo:api.getkwik.co', number: null });
    expect(parseGithubLink(`https://github.com/${REPO}/issues`)).toEqual({ repo: REPO, query: 'is:issue state:open', number: null });
    expect(parseGithubLink(`https://github.com/${REPO}/issues/3909`)).toEqual({ repo: REPO, query: null, number: 3909 });
    expect(() => parseGithubLink(`https://github.com/${REPO}/pull/1`)).toThrow(/issues link/);
    expect(() => parseGithubLink('https://gitlab.com/a/b/issues')).toThrow(/github.com/);
    expect(() => parseGithubLink('not a url')).toThrow(/not a link/);
    expect(linkName(parseGithubLink(LINK))).toBe('security-vulnerabilities · label:repo:api.getkwik.co');
    expect(linkUrl(parseGithubLink(LINK))).toBe(linkUrl(parseGithubLink(linkUrl(parseGithubLink(LINK))))); // canonical is stable
  });

  it('import brings in only the ticked open issues; sync adds new matches, never skipped ones, and closes ones that left', async () => {
    const ctx = tmpCtx();
    const links = new Links(ctx);
    let rows = [gi(1), gi(2), gi(3), gi(4, 'CLOSED')];
    const calls = fakeGh(() => rows);
    const p = await links.preview(LINK);
    expect(p.issues.map((i) => [i.number, i.issue_id])).toEqual([[1, null], [2, null], [3, null], [4, null]]);
    expect(calls[0].args).toEqual(['issue', 'list', '-R', REPO, '--search', 'is:issue state:open label:repo:api.getkwik.co', '--state', 'all', '--limit', '300', '--json', 'number,title,url,state,createdAt,labels,body']);

    const r = await links.import(LINK, [1, 2, 4]); // 3 unticked, 4 closed
    expect(r.added).toHaveLength(2);
    const one = ctx.store.findIssue('github', `${REPO}#1`)!;
    expect(one).toMatchObject({ state: 'new', title: 'Finding 1', link_id: r.link.id, url: `https://github.com/${REPO}/issues/1`, raw_excerpt: 'body 1' });
    expect(ctx.store.findIssue('github', `${REPO}#3`)).toBeNull();

    // #2 closed on GitHub, #5 new, #3 still skipped.
    rows = [gi(1), gi(2, 'CLOSED'), gi(3), gi(5)];
    expect(await links.sync(r.link.id)).toEqual({ added: 1, closed: 1 });
    expect(ctx.store.findIssue('github', `${REPO}#2`)).toMatchObject({ state: 'done', state_note: LEFT_LINK });
    expect(ctx.store.findIssue('github', `${REPO}#5`)?.state).toBe('new');
    expect(ctx.store.findIssue('github', `${REPO}#3`)).toBeNull();
    expect(ctx.store.findIssue('github', `${REPO}#1`)?.state).toBe('new');
  });

  it('a failed read is kept on the link and changes nothing', async () => {
    const ctx = tmpCtx();
    const links = new Links(ctx);
    fakeGh(() => [gi(1)]);
    const { link } = await links.import(LINK, [1]);
    setGhExec(async () => ({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }));
    expect(await links.sync(link.id)).toMatchObject({ added: 0, closed: 0, error: 'gh: HTTP 401: Bad credentials' });
    expect(ctx.store.link(link.id)?.last_error).toContain('401');
    expect(ctx.store.findIssue('github', `${REPO}#1`)?.state).toBe('new');
  });

  it('a Refresh of only a link reads it with gh and runs no collector (no Claude)', async () => {
    const ctx = tmpCtx();
    const inv = new Investigator(ctx, () => {});
    const started: number[] = [];
    inv.starter = async (id) => { started.push(id); return 'started'; };
    inv.refill = () => ctx.store.queuedIssues(5).map((i) => i.id);
    const w = new Watcher(ctx, inv);
    fakeGh(() => [gi(1)]);
    const { link } = await w.links.import(LINK, []);
    fakeGh(() => [gi(1), gi(2)]);
    setSpawner(() => { throw new Error('collector must not run'); });
    expect(await w.tick('refresh', [`link:${link.id}`])).toMatchObject({ ok: true, added: 1 });
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toEqual([ctx.store.findIssue('github', `${REPO}#2`)!.id]); // the new match queues by itself
    expect(ctx.store.findIssue('github', `${REPO}#1`)).toBeNull(); // left unticked at import
  });
});

describe('import queue', () => {
  it('every imported issue queues; kick refills from the store so sessions start as slots free, even after a restart', async () => {
    const ctx = tmpCtx();
    const started: number[] = [];
    let free = 2;
    const inv = new Investigator(ctx, () => {});
    inv.starter = async (id) => { if (!free) return 'busy'; free--; started.push(id); ctx.store.transition(id, 'investigating'); return 'started'; };
    inv.refill = () => ctx.store.queuedIssues(5).map((i) => i.id);
    fakeGh(() => [1, 2, 3, 4, 5].map((n) => gi(n)));
    const links = new Links(ctx);
    await links.import(LINK, [1, 2, 3, 4, 5]);
    ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'sixth: past the 5 one pass queues' });
    inv.kick();
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toHaveLength(2);
    // A session finished (its Stop kicks the queue) — a fresh Investigator, as after a restart, still finds the rest.
    const inv2 = new Investigator(ctx, () => {});
    inv2.starter = inv.starter; inv2.refill = inv.refill;
    free = 10;
    inv2.kick();
    await new Promise((r) => setTimeout(r, 10));
    inv2.kick(); // upkeep, every 3 min
    await new Promise((r) => setTimeout(r, 10));
    // Jira and Slack too: with the watcher off, issues past one Refresh's 5 sat "Queued" for good (17 Dec).
    expect(started).toHaveLength(6);
    expect(ctx.store.findIssue('jira', 'CHECKOUT-1')?.state).toBe('investigating');
  });
});

describe('store migration', () => {
  it("an old database (source CHECK without 'github') keeps its rows and accepts GitHub issues", () => {
    const dir = tmpCtx().dataDir;
    const file = path.join(dir, 'old.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE issues (id INTEGER PRIMARY KEY, ukey TEXT NOT NULL UNIQUE, source TEXT NOT NULL CHECK (source IN ('jira','health','fire')),
      external_id TEXT NOT NULL, title TEXT NOT NULL, url TEXT, merchant TEXT, raw_excerpt TEXT, created_at TEXT, seen_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      state TEXT NOT NULL, state_note TEXT, result_json TEXT, inv_version INTEGER NOT NULL DEFAULT 0, draft_text TEXT,
      wrapup_status TEXT, wrapup_version INTEGER, wrapup_error TEXT, parent_id INTEGER);
      INSERT INTO issues (id, ukey, source, external_id, title, seen_at, updated_at, state, inv_version) VALUES (7, 'jira:CHECKOUT-9', 'jira', 'CHECKOUT-9', 'Old', 't', 't', 'done', 2);`);
    db.close();
    const s = new Store(file);
    expect(s.getIssue(7)).toMatchObject({ external_id: 'CHECKOUT-9', state: 'done', inv_version: 2, handled_by: null, link_id: null });
    expect(s.insertIssue({ source: 'github', external_id: `${REPO}#1`, title: 'x' })).toBe(8);
    s.close();
    expect(new Store(file).getIssue(8)?.source).toBe('github'); // re-opening doesn't migrate again
  });
});

describe('GitHub replies', () => {
  const ready = (action: 'reply_thread' | 'close_alert', verdict = 'bug') => {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const id = ctx.store.insertIssue({ source: 'github', external_id: `${REPO}#7`, title: 'Finding 7' })!;
    const r = { ...GOOD_RESULT, verdict, recommended_action: action, signal_recovered: null, draft: { channel: 'github', target: `${REPO}#7`, text: 'Fixed in PR #12; verified.' } };
    ctx.store.transition(id, 'investigating');
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(r), inv_version: 1, draft_text: r.draft.text });
    return { ctx, id };
  };

  it('plans a comment, or comment + close (not planned for not-an-issue); a GitHub draft on a Jira issue has nowhere to go', () => {
    const a = ready('reply_thread');
    expect(plannedAction(a.ctx.store.getIssue(a.id)!, a.ctx.store.result(a.ctx.store.getIssue(a.id)!))).toMatchObject({ action: 'github_comment', target: `${REPO}#7` });
    const b = ready('close_alert');
    expect(plannedAction(b.ctx.store.getIssue(b.id)!, b.ctx.store.result(b.ctx.store.getIssue(b.id)!))?.action).toBe('github_comment_close');
    const c = ready('close_alert', 'not_an_issue');
    expect(plannedAction(c.ctx.store.getIssue(c.id)!, c.ctx.store.result(c.ctx.store.getIssue(c.id)!))?.action).toBe('github_comment_close_not_planned');
    const jira = { ...a.ctx.store.getIssue(a.id)!, source: 'jira' as const, external_id: 'CHECKOUT-1' };
    expect(plannedAction(jira, a.ctx.store.result(a.ctx.store.getIssue(a.id)!))).toBeNull();
    expect(ghSteps('github_comment_close', `${REPO}#7`, 'hi')).toEqual([
      { what: 'Add the comment', args: ['issue', 'comment', '7', '-R', REPO, '--body-file', '-'], stdin: 'hi' },
      { what: 'Close the issue', args: ['issue', 'close', '7', '-R', REPO, '--reason', 'completed'] },
    ]);
  });

  it('live: comments (text on stdin), closes, reads back; done only when the comment is there and the issue closed', async () => {
    const { ctx, id } = ready('close_alert');
    const calls = fakeGh(() => [], (args) => args[1] === 'view' ? { code: 0, stdout: JSON.stringify({ state: 'CLOSED', comments: [{ body: 'Fixed in PR #12;\r\nverified.' }] }), stderr: '' } : args[1] === 'comment' || args[1] === 'close' ? { code: 0, stdout: 'ok', stderr: '' } : null);
    const { approvalId } = approve(ctx, id, { action: 'github_comment_close', target: `${REPO}#7`, text: 'Fixed in PR #12; verified.', inv_version: 1 }, { run: false });
    await execute(ctx, approvalId);
    expect(calls.map((c) => c.args[1])).toEqual(['comment', 'close', 'view']);
    expect(calls[0].stdin).toBe('Fixed in PR #12; verified.');
    expect(ctx.store.getIssue(id)?.state).toBe('done');
  });

  it('live: the close failing leaves it partial; Finish runs only the close', async () => {
    const { ctx, id } = ready('close_alert');
    let closeOk = false;
    const calls = fakeGh(() => [], (args) => args[1] === 'comment' ? { code: 0, stdout: 'ok', stderr: '' }
      : args[1] === 'close' ? (closeOk ? { code: 0, stdout: 'ok', stderr: '' } : { code: 1, stdout: '', stderr: 'HTTP 403' })
      : args[1] === 'view' ? { code: 0, stdout: JSON.stringify({ state: closeOk ? 'CLOSED' : 'OPEN', comments: [{ body: 'Fixed in PR #12; verified.' }] }), stderr: '' } : null);
    const { approvalId } = approve(ctx, id, { action: 'github_comment_close', target: `${REPO}#7`, text: 'Fixed in PR #12; verified.', inv_version: 1 }, { run: false });
    await execute(ctx, approvalId);
    expect(ctx.store.getIssue(id)?.state).toBe('partial');
    closeOk = true;
    calls.length = 0;
    await finishApproval(ctx, id);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.map((c) => c.args[1])).toEqual(['close', 'view']); // never comments twice
    expect(ctx.store.getIssue(id)?.state).toBe('done');
  });

  it('dry run posts nothing and files are refused on a GitHub reply', async () => {
    const { ctx, id } = ready('reply_thread');
    ctx.config.executor.live = false;
    const calls = fakeGh(() => []);
    expect(() => approve(ctx, id, { action: 'github_comment', target: `${REPO}#7`, text: 'x', inv_version: 1, attachments: ['a.pdf'] }, { run: false })).toThrow(/Jira reply/);
    const { approvalId } = approve(ctx, id, { action: 'github_comment', target: `${REPO}#7`, text: 'x', inv_version: 1 }, { run: false });
    await execute(ctx, approvalId);
    expect(calls).toEqual([]);
    expect(ctx.store.getApproval(approvalId)?.status).toBe('dry_run');
  });

  it('the session is told: findings first (no draft), then the checkout-dev fix and report_prs; no oncall skill or KwikScout', () => {
    const ctx = tmpCtx();
    const id = ctx.store.insertIssue({ source: 'github', external_id: `${REPO}#7`, title: 'Finding 7', url: `https://github.com/${REPO}/issues/7` })!;
    const text = issueInstructions(ctx.store.getIssue(id)!, '/tmp/x', [], '/skill');
    expect(text).toContain(`gh issue view 7 -R ${REPO} --comments`);
    expect(text).toContain('Findings first');
    expect(text).toContain('draft null');
    expect(text).toContain('load the checkout-dev skill');
    expect(text).toContain('report_prs');
    expect(text).not.toContain('- Load the checkout-oncall skill');
    expect(text).toContain('close every tab you opened as soon as that browser step is done'); // stopped sessions left tab groups behind
    expect(issueWrapupPrompt(ctx.store.getIssue(id)!, 'closed')).toContain('checkout-dev skill');
    expect(issueWrapupPrompt(ctx.store.getIssue(id)!, 'closed')).not.toContain('KwikScout');
  });
});
