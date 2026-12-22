import { afterEach, describe, expect, it } from 'vitest';
import { TEST_ME } from './fixtures/team.ts';
import { setSpawner } from '../server/claude.ts';
import { Investigator } from '../server/investigator.ts';
import { CLOSED_IN_JIRA, cmpTs, parseCollector, Watcher, type Activity } from '../server/watcher.ts';
import { collectorPrompt } from '../server/prompts.ts';
import { fakeClaude, init, result, tmpCtx } from './helpers.ts';

afterEach(() => setSpawner(null));

const collector = (items: object[], errors: object[] = []) => JSON.stringify({ items, errors });
const jira = (n: number) => ({ source: 'jira', external_id: `CHECKOUT-${n}`, title: `T${n}`, ours: true });

describe('collector parsing', () => {
  it('drops items with bad sources or ids', () => {
    const c = parseCollector(collector([
      jira(1), { source: 'jira', external_id: 'OTHER-1', title: 'x' }, { source: 'email', external_id: 'x' },
      { source: 'health', external_id: '1764432000.000100', title: 'drop', ours: false, reason: 'custom_checkout' },
      { source: 'fire', external_id: 'not-a-ts', title: 'x' },
    ]));
    expect(c.items.map((i) => i.external_id)).toEqual(['CHECKOUT-1', '1764432000.000100']);
    expect(c.items[1].ours).toBe(false);
  });

  it('a connector notice is not a fetch failure when the source still returned items', () => {
    const notice = { source: 'jira', message: 'Notice, not a fetch failure: the Atlassian connection is using a deprecated V1 endpoint (removed 2027-03-01).' };
    const c = parseCollector(collector([jira(1)], [notice]));
    expect(c.errors).toEqual([]);
    expect(c.notices).toEqual([notice]);
    // Same text but nothing came back from that source: keep it as an error (it may really have failed).
    expect(parseCollector(collector([], [notice])).errors).toEqual([notice]);
    // Real failures are untouched.
    const real = { source: 'jira', message: 'Unauthorized: token expired' };
    expect(parseCollector(collector([jira(1)], [real])).errors).toEqual([real]);
  });

  it('"no new posts" and a recovered fetch are not failures (1 Dec: the watcher paused on all three)', () => {
    const errs = [
      { source: 'jira', message: 'First full JQL search returned a 51,460-character result and was saved to a file that this session cannot read. Recovered by re-running the same JQL without the comment field (all 15 tickets listed).' },
      { source: 'health', message: 'No new top-level posts in #health-channel (C04NYQ2GL4R) newer than ts 1796052900.968879; read returned an empty result.' },
      { source: 'fire', message: 'No new top-level posts in #fire-aka-merchant-care newer than ts 1796050955.127269; read returned an empty result.' },
    ];
    const c = parseCollector(collector([jira(1)], errs));
    expect(c.errors).toEqual([]);
    expect(c.notices).toHaveLength(3);
    // "Recovered" with nothing returned, or with failure words, stays an error.
    expect(parseCollector(collector([], [errs[0]])).errors).toHaveLength(1);
    const auth = { source: 'health', message: 'Unauthorized — read returned an empty result' };
    expect(parseCollector(collector([], [auth])).errors).toEqual([auth]);
    const p = collectorPrompt({ slackOldest: { health: '1.0', fire: '2.0' } });
    expect(p).toContain('NOT "comment"');
    expect(p).toContain('key in (K1,K2,K3,K4,K5)');
    // #83: an old post with replies gets one thread read; answered by me → not ours (no new incident).
    expect(p).toContain('mcp__claude_ai_Slack__slack_read_thread');
    expect(p).toContain('"already answered"');
  });

  it('throws on output without items', () => {
    expect(() => parseCollector('sorry, I could not do that')).toThrow();
  });

  it('compares Slack ts exactly', () => {
    expect(cmpTs('1764432000.000101', '1764432000.000100')).toBe(1);
    expect(cmpTs('1764432000.1', '1764432000.000100')).toBe(1);
    expect(cmpTs('1764431999.999999', '1764432000.000000')).toBe(-1);
  });
});

describe('watcher tick', () => {
  function setup() {
    const ctx = tmpCtx();
    const started: number[][] = [];
    const inv = new Investigator(ctx, () => {});
    inv.enqueue = (ids) => { started.push(ids); };
    return { ctx, w: new Watcher(ctx, inv), started };
  }

  it('is off by default', () => {
    expect(setup().w.on).toBe(false);
  });

  it('each refresh sends waiting issues with no real blocker back to their session; a real blocker or our open PR stays (2 Dec)', async () => {
    const { ctx, w } = setup();
    const mk = (n: number, result: object, note: string | null = null) => {
      const id = ctx.store.insertIssue({ source: 'jira', external_id: `CHECKOUT-${n}`, title: `T${n}`, url: null, created_at: null, merchant: null, raw_excerpt: null })!;
      ctx.store.transition(id, 'investigating', null);
      ctx.store.transition(id, 'waiting', note, { result_json: JSON.stringify(result) });
      return id;
    };
    const stale = mk(1, { recommended_action: 'wait', action_note: 'Assigned to Sathwik' });
    mk(2, { recommended_action: 'wait', blocker: { kind: 'needs_you', detail: 'run the script' } });
    mk(3, { recommended_action: 'reply_thread' }, 'Fix PR open — review it on GitHub; this closes when it merges');
    mk(4, { recommended_action: 'wait' }, 'Fix PR open — review it on GitHub; this closes when it merges');
    const sent: number[] = [];
    w.onStaleWait = (id) => sent.push(id);
    fakeClaude(() => [init([]), result(collector([jira(1), jira(2), jira(3), jira(4)].map((j) => ({ ...j, status: 'TO DO' }))))]);
    await w.tick('test');
    expect(sent).toEqual([stale]);
  });

  it('dedupes across ticks, starts at most 5, queues the rest', async () => {
    const { ctx, w, started } = setup();
    const items = [1, 2, 3, 4, 5, 6, 7].map(jira);
    fakeClaude(() => [init([]), result(collector(items))]);
    expect(await w.tick('test')).toMatchObject({ ok: true, added: 7 });
    expect(started[0]).toHaveLength(5);
    expect(await w.tick('test')).toMatchObject({ ok: true, added: 0 });
    expect(ctx.store.listIssues()).toHaveLength(7);
    expect(ctx.store.getCursor('jira').cursor).not.toBeNull();
  });

  it('Refresh of some sources: only those are fetched; the others keep their cursor and close nothing', async () => {
    const { ctx, w } = setup();
    fakeClaude(() => [init([]), result(collector([jira(1)]))]);
    await w.tick('test');
    const full = w.lastTickAt;
    const jiraCur = ctx.store.getCursor('jira').cursor;
    const healthCur = ctx.store.getCursor('health').cursor;
    const t = Math.floor(Date.now() / 1000);
    // #health only: no Jira ticket in the output, yet CHECKOUT-1 is not "Closed in Jira"; a stray Jira item is dropped.
    const calls = fakeClaude(() => [init([]), result(collector([{ source: 'health', external_id: `${t}.000100`, title: 'drop', ours: true }, jira(9)]))]);
    expect(await w.tick('refresh', ['health'])).toMatchObject({ ok: true, added: 1 });
    expect(calls[0].prompt).toContain('#health-channel');
    expect(calls[0].prompt).not.toContain('searchJiraIssuesUsingJql');
    expect(calls[0].prompt).not.toContain('#fire-aka-merchant-care (');
    expect(calls[0].prompt).toContain('this one fetch');
    const keys = ctx.store.listIssues().map((i) => [i.external_id, i.state]);
    expect(keys).toEqual(expect.arrayContaining([['CHECKOUT-1', 'new'], [`${t}.000100`, 'new']]));
    expect(keys.some(([k]) => k === 'CHECKOUT-9')).toBe(false);
    expect(ctx.store.getCursor('jira').cursor).toBe(jiraCur);
    expect(ctx.store.getCursor('health').cursor).not.toBe(healthCur);
    expect(w.lastTickAt).toBe(full); // "Synced" for all three stays the last full pass
    expect(w.tickingSources).toEqual([]);
  });

  it('a connector down for a source that was not picked does not pause the watcher', async () => {
    const { ctx, w } = setup();
    w.on = true;
    fakeClaude(() => [{ ...init([]), mcp_servers: [{ name: 'claude.ai Slack', status: 'needs-auth' }, { name: 'claude.ai Atlassian', status: 'connected' }] }, result(collector([jira(1)]))]);
    await w.tick('refresh', ['jira']);
    expect(w.banner).toBeNull();
    expect(ctx.store.listIssues()).toHaveLength(1);
    w.stop();
  });

  it('the collector prompt lists only the picked fetches, all three by default', () => {
    const base = { slackOldest: { health: '1.0', fire: '2.0' } };
    const all = collectorPrompt(base);
    expect(all).toContain('these 3 fetches');
    expect(all).not.toContain('Do NOT fetch');
    const two = collectorPrompt({ ...base, sources: ['jira', 'fire'] });
    expect(two).toContain('these 2 fetches');
    expect(two).toContain('Do NOT fetch #health-channel');
    expect(two).toContain('2. Slack #fire-aka-merchant-care');
  });

  it('watcher off (PM #15): the status read closes tickets that left the filter; a key Jira did not return stays', async () => {
    const { ctx, w } = setup();
    fakeClaude(() => [init([]), result(collector([1, 2, 3].map(jira)))]);
    await w.tick('test');
    const id = (n: number) => ctx.store.findIssue('jira', `CHECKOUT-${n}`)!.id;
    const jqls: string[] = [];
    const closed = await w.syncJiraStatuses(async (jql) => { jqls.push(jql); return [{ key: 'CHECKOUT-1', status: 'Not an Issue' }, { key: 'CHECKOUT-2', status: 'In Progress' }]; });
    expect(jqls.map((q) => q.match(/CHECKOUT-\d/g)!.sort())).toEqual([['CHECKOUT-1', 'CHECKOUT-2', 'CHECKOUT-3']]); // listIssues order varies
    expect(closed).toBe(1);
    expect([1, 2, 3].map((n) => ctx.store.getIssue(id(n))!.state)).toEqual(['done', 'new', 'new']);
    expect(ctx.store.getIssue(id(1))!.state_note).toBe(CLOSED_IN_JIRA);
    expect(ctx.store.getIssue(id(2))!.jira_status).toBe('In Progress');
  });

  it('only the oncall filter\'s statuses count as open; leaving them closes from any state but a running post', async () => {
    const { ctx, w } = setup();
    fakeClaude(() => [init([]), result(collector([1, 2, 3, 4, 5].map(jira)))]);
    await w.tick('test');
    const id = (n: number) => ctx.store.findIssue('jira', `CHECKOUT-${n}`)!.id;
    ctx.store.transition(id(1), 'investigating');
    ctx.store.transition(id(2), 'investigating'); ctx.store.transition(id(2), 'ready');
    ctx.store.transition(id(2), 'approved'); // our own post is running
    ctx.store.transition(id(3), 'investigating'); ctx.store.transition(id(3), 'ready'); ctx.store.transition(id(3), 'approved'); ctx.store.transition(id(3), 'partial');
    // #4 is reported Done (a stray item outside the filter); #5 is In Progress (tracked); #1-#3 left the filter.
    fakeClaude(() => [init([]), result(collector([{ ...jira(4), status: 'Done' }, { ...jira(5), status: 'In Progress' }]))]);
    await w.tick('test');
    const st = (n: number) => ctx.store.getIssue(id(n))!.state;
    expect([st(1), st(2), st(3), st(4), st(5)]).toEqual(['done', 'approved', 'done', 'done', 'new']);
    expect(ctx.store.getIssue(id(1))!.state_note).toBe(CLOSED_IN_JIRA);
    const p = collectorPrompt({ slackOldest: { health: '1.0', fire: '2.0' } });
    expect(p).toContain('status IN ("In Progress","Need More Information/CNR","New","Reopened","TO DO","Blocked","In Development","QA to Dev","Re-Open")');
    expect(p).toContain('LAST comment');
  });

  it('a ticket that leaves the filter with an unposted reply card keeps it and asks its session, once per card (#80)', async () => {
    const { ctx, w } = setup();
    const told: number[] = [];
    let busy = true;
    w.onLeftWithCard = async (i) => { told.push(i); return !busy; };
    fakeClaude(() => [init([]), result(collector([1, 2].map(jira)))]);
    await w.tick('test');
    const id = (n: number) => ctx.store.findIssue('jira', `CHECKOUT-${n}`)!.id;
    ctx.store.transition(id(1), 'investigating'); ctx.store.transition(id(1), 'ready', null, { inv_version: 2, draft_text: 'correction: the key is not issued yet' });
    ctx.store.transition(id(2), 'investigating'); ctx.store.transition(id(2), 'ready'); // no draft
    fakeClaude(() => [init([]), result(collector([]))]);
    await w.tick('test');
    expect(ctx.store.getIssue(id(1))!.state).toBe('ready');
    expect(ctx.store.getIssue(id(2))!.state).toBe('done');
    expect(told).toEqual([id(1)]);
    busy = false;
    let done!: () => void;
    w.onLeftWithCard = (i) => { told.push(i); return new Promise((ok) => { done = () => ok(true); }); };
    await w.tick('test');
    await w.tick('test'); // the first notice is still on its way: not sent twice (CHECKOUT-30841)
    done();
    await new Promise((r) => setTimeout(r, 0)); // the session couldn't start (memory pressure, CHECKOUT-30841): asked again on the next check
    expect(told).toEqual([id(1), id(1)]);
    await w.tick('test'); // delivered: same card, not asked again
    expect(told).toEqual([id(1), id(1)]);
    ctx.store.updateIssue(id(1), { inv_version: 3, draft_text: 'reworded' });
    await w.tick('test'); // a new card version: asked again
    expect(told).toEqual([id(1), id(1), id(1)]);
  });

  it('a done ticket moving into Re-Open reopens once; staying there or a plain open status does not', async () => {
    const { ctx, w } = setup();
    const seen: string[] = [];
    w.onReopened = (r) => { seen.push(`${r.key}:${r.status}`); ctx.store.transition(r.issueId, 'investigating'); };
    fakeClaude(() => [init([]), result(collector([{ ...jira(1), status: 'TO DO' }, { ...jira(2), status: 'TO DO' }]))]);
    await w.tick('test');
    const id = (n: number) => ctx.store.findIssue('jira', `CHECKOUT-${n}`)!.id;
    for (const n of [1, 2]) ctx.store.transition(id(n), 'done', 'posted');
    // #1 is reopened by someone; #2 stays TO DO (Rajath marked it done himself) — no loop for it.
    fakeClaude(() => [init([]), result(collector([{ ...jira(1), status: 'Re-Open' }, { ...jira(2), status: 'TO DO' }]))]);
    await w.tick('test');
    expect(seen).toEqual(['CHECKOUT-1:Re-Open']);
    expect(ctx.store.getIssue(id(1))!.state).toBe('investigating'); // and Re-Open is open: not closed again
    ctx.store.transition(id(1), 'ready'); ctx.store.transition(id(1), 'done', 'answered again');
    await w.tick('test'); // still Re-Open: no second reopen
    expect(seen).toHaveLength(1);
  });

  it("someone else's new comment goes to the issue's session; first sightings, Rajath's own and closed issues don't", async () => {
    const { ctx, w } = setup();
    const seen: Activity[] = [];
    w.onActivity = (a) => seen.push(a);
    const c = (n: number, created: string, author_id = 'acc-arun') => ({ ...jira(n), last_comment: { author_id, author: author_id === TEST_ME.jiraAccountId ? 'Rajath' : 'Arun', created, text: `analysis ${n}` } });
    fakeClaude(() => [init([]), result(collector([c(1, '2026-11-30T10:00:00Z'), c(2, '2026-11-30T10:00:00Z'), c(3, '2026-11-30T10:00:00Z')]))]);
    await w.tick('test');
    expect(seen).toEqual([]); // first sighting only records
    const id = (n: number) => ctx.store.findIssue('jira', `CHECKOUT-${n}`)!.id;
    for (const n of [1, 2, 3]) { ctx.store.transition(id(n), 'investigating'); ctx.store.transition(id(n), 'ready'); }
    ctx.store.transition(id(3), 'done', 'posted');
    fakeClaude(() => [init([]), result(collector([c(1, '2026-11-30T11:00:00Z'), c(2, '2026-11-30T11:00:00Z', TEST_ME.jiraAccountId), { ...c(3, '2026-11-30T11:00:00Z') }]))]);
    await w.tick('test');
    expect(seen.map((a) => [a.key, a.comment.text])).toEqual([['CHECKOUT-1', 'analysis 1']]);
    fakeClaude(() => [init([]), result(collector([c(1, '2026-11-30T11:00:00Z'), c(2, '2026-11-30T11:00:00Z', TEST_ME.jiraAccountId)]))]);
    await w.tick('test');
    expect(seen).toHaveLength(1); // the same comment isn't sent twice
  });

  it('with the watcher off, the status check also hands someone\'s new comment to the issue\'s session (PM #23)', async () => {
    const { ctx, w } = setup();
    const seen: string[] = [];
    w.onActivity = (a) => seen.push(`${a.key}: ${a.comment.text}`);
    const lc = (created: string, text: string) => ({ author_id: 'acc-deepak', author: 'Deepak', created, text });
    fakeClaude(() => [init([]), result(collector([{ ...jira(1), last_comment: lc('2026-12-10T10:00:00Z', 'first') }]))]);
    await w.tick('test');
    const id = ctx.store.findIssue('jira', 'CHECKOUT-1')!.id;
    ctx.store.transition(id, 'investigating'); ctx.store.transition(id, 'ready');
    await w.syncJiraStatuses(async () => [{ key: 'CHECKOUT-1', status: 'In Progress', last_comment: lc('2026-12-11T10:00:00Z', 'already replied to the merchant') }]);
    expect(seen).toEqual(['CHECKOUT-1: already replied to the merchant']);
  });

  it('activity: an OpsGuard ack, a comment from before the session started, and a repeat are not sent (#62 #67)', async () => {
    const { ctx, w } = setup();
    const seen: string[] = [];
    w.onActivity = (a) => seen.push(a.comment.text);
    w.sessionStartedAt = () => '2026-11-30T10:30:00Z';
    const c = (created: string, text: string, author = 'Anupriya') => ({ ...jira(1), last_comment: { author_id: `acc-${author}`, author, created, text } });
    fakeClaude(() => [init([]), result(collector([c('2026-11-30T10:00:00Z', 'first')]))]);
    await w.tick('test');
    const id = ctx.store.findIssue('jira', 'CHECKOUT-1')!.id;
    ctx.store.transition(id, 'investigating');
    for (const [created, text, author] of [
      ['2026-11-30T10:20:00Z', 'before the session read it', 'Anupriya'],
      ['2026-11-30T10:40:00Z', 'Alert acknowledged by Nutalapati Sathwik in OpsGuard', 'DevOps Team'],
      ['2026-11-30T11:00:00Z', 'could you please check this once', 'Anupriya'],
    ]) {
      fakeClaude(() => [init([]), result(collector([c(created, text, author)]))]);
      await w.tick('test');
    }
    // the collector reports the same comment again with a re-formatted time: not a second notice
    ctx.store.db.prepare('UPDATE issues SET last_comment_at = ? WHERE id = ?').run('2026-11-30T10:59:00Z', id);
    fakeClaude(() => [init([]), result(collector([c('2026-11-30T16:30:00+05:30', 'could you please check this once')]))]);
    await w.tick('test');
    expect(seen).toEqual(['could you please check this once']);
  });

  it('marks a known ticket done when it drops off the open Jira filter', async () => {
    const { ctx, w } = setup();
    fakeClaude(() => [init([]), result(collector([jira(1), jira(2)]))]);
    await w.tick('test');
    fakeClaude(() => [init([]), result(collector([jira(2)]))]);
    await w.tick('test');
    const byKey = Object.fromEntries(ctx.store.listIssues().map((i) => [i.external_id, i]));
    expect(byKey[jira(1).external_id].state).toBe('done');
    expect(byKey[jira(1).external_id].state_note).toBe(CLOSED_IN_JIRA);
    expect(byKey[jira(2).external_id].state).toBe('new');
  });

  it('stores not-ours Slack posts without investigating and advances the cursor', async () => {
    const { ctx, w, started } = setup();
    const t = Math.floor(Date.now() / 1000);
    const a = `${t - 60}.000100`;
    const b = `${t - 30}.000100`;
    fakeClaude(() => [init([]), result(collector([
      { source: 'health', external_id: a, title: 'GKP drop', ours: false, reason: 'custom_checkout' },
      { source: 'health', external_id: b, title: 'one8 notify failure', ours: true },
    ]))]);
    await w.tick('test');
    const states = ctx.store.listIssues().map((i) => [i.external_id, i.state]);
    expect(states).toEqual(expect.arrayContaining([[a, 'not_ours'], [b, 'new']]));
    expect(started[0]).toHaveLength(1);
    expect(ctx.store.getCursor('health').cursor).toBe(b);
  });

  it('pauses with a banner when a source fails, without advancing that cursor', async () => {
    const { ctx, w } = setup();
    w.on = true;
    fakeClaude(() => [init([]), result(collector([jira(1)], [{ source: 'fire', message: 'Slack connector needs auth' }]))]);
    await w.tick('test');
    expect(w.on).toBe(false);
    expect(w.banner).toMatch(/Slack connector needs auth/);
    expect(ctx.store.getCursor('fire').cursor).toBeNull();
    expect(ctx.store.getCursor('jira').cursor).not.toBeNull();
    w.stop();
  });

  it('pauses when the collector run itself fails', async () => {
    const { w } = setup();
    fakeClaude(() => []);
    const r = await w.tick('test');
    expect(r.ok).toBe(false);
    expect(w.banner).toMatch(/Collector failed/);
  });

  it('pauses at the 5-hour guard before running anything', async () => {
    const { ctx, w } = setup();
    ctx.store.setMeta('usage', { five_hour: { utilization: 0.7, resetsAt: 9999999999 }, seven_day: null, updatedAt: null });
    const calls = fakeClaude(() => [init([]), result(collector([]))]);
    await w.tick('test');
    expect(calls).toHaveLength(0);
    expect(w.banner).toMatch(/5-hour/);
  });
});

describe('connector state', () => {
  it('treats a non-connected Slack connector as a source failure', async () => {
    const ctx = tmpCtx();
    const inv = new Investigator(ctx, () => {});
    inv.enqueue = () => {};
    const w = new Watcher(ctx, inv);
    fakeClaude(() => [{ ...init([]), mcp_servers: [{ name: 'claude.ai Slack', status: 'needs-auth' }, { name: 'claude.ai Atlassian', status: 'connected' }] },
      result(JSON.stringify({ items: [{ source: 'jira', external_id: 'CHECKOUT-5', title: 'x' }], errors: [] }))]);
    await w.tick('test');
    expect(w.banner).toMatch(/claude.ai Slack is needs-auth/);
    expect(ctx.store.getCursor('health').cursor).toBeNull();
    expect(ctx.store.listIssues()).toHaveLength(1);
  });
});
