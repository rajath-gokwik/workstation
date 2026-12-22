// Replay of the One8 flash sale (29 Nov 2026, ~21:00 IST): 3 Jira alerts, 1 #health post and 8 #fire messages from one
// conversation became 12 issues, 3 duplicate investigations and 3 near-identical reply cards. Per DESIGN.md they
// must become ONE incident with ONE session; chatter makes no work of its own. (Names below are placeholders.)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSpawner } from '../server/claude.ts';
import { approveAll, plannedAction } from '../server/executor.ts';
import { placeItems, slackPermalink, type Incoming } from '../server/incidents.ts';
import { Investigator } from '../server/investigator.ts';
import { kwikStage, TranscriptState, withGradesFrom } from '../server/sessions/transcript.ts';
import { Terminals, terminalsConfig } from '../server/terminals/service.ts';
import { setTmuxExec, type ExecResult } from '../server/terminals/tmux.ts';
import { parseCollector, Watcher } from '../server/watcher.ts';
import { RESEND_GUARD_MS, Wrapup } from '../server/wrapup.ts';
import { handlerWrapupPrompt } from '../server/sessions/prompts.ts';
import { fakeClaude, GOOD_RESULT, init, result, tmpCtx, toolResult, toolUse, type FakeCall } from './helpers.ts';

const RAJATH = 'U0TESTUSR01';
const jira = (key: string, title: string, created: string): Record<string, unknown> =>
  ({ source: 'jira', external_id: key, title, created_at: created, merchant: 'One8', ours: true, incident: 'one8-sale' });
const fire = (ts: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ source: 'fire', external_id: ts, title, ours: true, asks: true, incident: 'one8-sale', ...extra });

/** What the collector returned during the sale, with the v4 fields filled in as the prompt asks. */
const ONE8 = [
  fire('1795966416.524729', 'Asks to check One8 asap', { merchant: 'One8', raw_excerpt: `<@${RAJATH}> Can we check this asap for One8?` }),
  fire('1795966428.436569', 'Image in checkout thread', { ours: false, asks: false, reason: 'file only' }),
  fire('1795966433.607409', 'Customers not able to check out', { asks: false }),
  { source: 'health', external_id: '1795966441.451059', title: 'Order notify failure', merchant: 'One8', ours: true, incident: 'one8-sale', asks: true },
  fire('1795966445.713819', 'Tags two people', { ours: false, asks: false }),
  fire('1795966495.090149', 'Rajath replied: checking', { ours: false, asks: false, reason: "Rajath's own post" }),
  fire('1795966501.897279', 'Someone guesses inventory', { ours: false, asks: false }),
  jira('CHECKOUT-30593', '[P1] [Create Order] Unable to Claim Inventory', '2026-11-29T21:07:44+05:30'),
  fire('1795966927.478819', 'Shopify 429 note', { ours: false, asks: false }),
  jira('CHECKOUT-30594', '[P1] ShopifyApiFailure', '2026-11-29T21:12:59+05:30'),
  fire('1795967601.578409', 'Asks 429 count during sale', { merchant: 'One8', asks: true }),
  jira('CHECKOUT-30595', '[P1] [Create Order] Too Many Auto Refunds', '2026-11-29T21:33:12+05:30'),
];

function setup() {
  const ctx = tmpCtx();
  const inv = new Investigator(ctx, () => {});
  const w = new Watcher(ctx, inv);
  const joined: [number, number][] = [];
  w.onJoined = (root, m) => joined.push([root, m]);
  return { ctx, w, joined };
}
const collected = (items: Record<string, unknown>[]) => parseCollector(JSON.stringify({ items, errors: [] }));
const OLDEST = { health: '0', fire: '0' };

describe('incidents: One8 replay (DESIGN.md)', () => {
  it('12 signals → 1 incident, 1 queued session; Jira tickets and real asks get their own reply, chatter none', () => {
    const { ctx, w } = setup();
    w.ingest(collected(ONE8), new Date(), OLDEST);
    const all = ctx.store.listIssues();
    const roots = all.filter((i) => i.parent_id == null && i.state !== 'not_ours');
    expect(roots).toHaveLength(1);
    const root = roots[0];
    expect(root.external_id).toBe('1795966416.524729'); // the first ask starts the incident
    expect(ctx.store.queuedIssues(10).map((i) => i.id)).toEqual([root.id]); // one session, not twelve
    const members = ctx.store.children(root.id);
    const needsReply = members.filter((m) => m.state === 'new').map((m) => m.external_id).sort();
    expect(needsReply).toEqual(['1795966441.451059', '1795967601.578409', 'CHECKOUT-30593', 'CHECKOUT-30594', 'CHECKOUT-30595'].sort());
    // Chatter is in the incident's timeline, with no work of its own.
    expect(members.filter((m) => m.state === 'joined').map((m) => m.external_id)).toContain('1795966495.090149');
    expect(all.filter((i) => i.state === 'not_ours' && i.parent_id == null)).toHaveLength(0);
  });

  it('without collector labels, the #fire burst still lands in one incident (same channel, within 30 min)', () => {
    const { ctx, w } = setup();
    const unlabeled = ONE8.filter((i) => i.source === 'fire').map((i) => ({ ...i, incident: null }));
    w.ingest(collected(unlabeled), new Date(), OLDEST);
    const fireRoots = ctx.store.listIssues().filter((i) => i.source === 'fire' && i.parent_id == null && i.state !== 'not_ours');
    expect(fireRoots).toHaveLength(1);
  });

  it('a later alert the collector links to the open incident joins it and the incident session is told', () => {
    const { ctx, w, joined } = setup();
    w.ingest(collected(ONE8.slice(0, 3)), new Date(), OLDEST);
    const root = ctx.store.listIssues().find((i) => i.parent_id == null && i.state === 'new')!;
    w.ingest(collected([{ ...jira('CHECKOUT-30595', '[P1] Too Many Auto Refunds', '2026-11-29T21:33:12+05:30'), incident: root.id }]), new Date(), OLDEST);
    const m = ctx.store.findIssue('jira', 'CHECKOUT-30595')!;
    expect(m.parent_id).toBe(root.id);
    expect(joined).toEqual([[root.id, m.id]]);
    expect(ctx.store.queuedIssues(10).map((i) => i.id)).toEqual([root.id]);
  });

  it('a known item is never regrouped, and an unrelated alert starts its own incident', () => {
    const { ctx, w } = setup();
    w.ingest(collected(ONE8), new Date(), OLDEST);
    const before = ctx.store.listIssues().length;
    w.ingest(collected([...ONE8, { source: 'jira', external_id: 'CHECKOUT-30598', title: '[P1] Order Creation Failing due to nector', ours: true, incident: null }]), new Date(), OLDEST);
    expect(ctx.store.listIssues()).toHaveLength(before + 1);
    expect(ctx.store.findIssue('jira', 'CHECKOUT-30598')!.parent_id).toBeNull();
  });

  it('every Slack item gets a permalink, so Open in Slack always works', () => {
    const c = collected([ONE8[0]]);
    expect(c.items[0].url).toBe(slackPermalink('C023MU6TD50', '1795966416.524729'));
    expect(c.items[0].url).toBe('https://gokwik.slack.com/archives/C023MU6TD50/p1795966416524729');
  });

  it('a burst post naming a different merchant does not join', () => {
    const items: Incoming[] = [
      { source: 'fire', external_id: '1795966416.524729', title: 'One8 down', merchant: 'One8', ours: true, reason: null, incident: null },
      { source: 'fire', external_id: '1795966500.000000', title: 'Other brand discounts broken', merchant: 'OtherBrand', ours: true, reason: null, incident: null },
    ];
    expect(placeItems(items, [], () => []).map((p) => p.parent)).toEqual([null, null]);
  });

  it('a Jira alert for the same merchant within 30 min joins the open incident and keeps its own reply (#66)', () => {
    const { ctx, w, joined } = setup();
    const g = (key: string, title: string, created: string, merchant: string | null = 'Gouda') => ({ source: 'jira', external_id: key, title, created_at: created, merchant, ours: true, incident: null });
    w.ingest(collected([g('CHECKOUT-30695', '[P1] Unable to Claim Inventory', '2026-12-03T10:17:00+05:30')]), new Date(), OLDEST);
    const root = ctx.store.findIssue('jira', 'CHECKOUT-30695')!.id;
    w.ingest(collected([
      g('CHECKOUT-30696', '[P1] Too Many Auto Refunds', '2026-12-03T10:33:00+05:30'),
      g('CHECKOUT-30697', '[P1] Too Many Auto Refunds', '2026-12-03T10:40:00+05:30', 'Other Brand'),
      g('CHECKOUT-30698', '[P1] Auto refunds', '2026-12-03T11:30:00+05:30'),
      g('CHECKOUT-30699', '[P1] no merchant', '2026-12-03T10:35:00+05:30', null),
    ]), new Date(), OLDEST);
    const m = (k: string) => ctx.store.findIssue('jira', k)!;
    expect(m('CHECKOUT-30696')).toMatchObject({ parent_id: root, state: 'new' });
    expect(m('CHECKOUT-30697').parent_id).toBeNull(); // another merchant
    expect(m('CHECKOUT-30698').parent_id).toBeNull(); // over 30 min after the last incident item
    expect(m('CHECKOUT-30699').parent_id).toBeNull(); // no merchant named
    expect(joined).toEqual([[root, m('CHECKOUT-30696').id]]);
  });
});

describe('incident session (one session answers every member)', () => {
  afterEach(() => { setTmuxExec(null); setSpawner(null); });
  async function setup() {
    const { Sessions } = await import('../server/sessions/service.ts');
    const ctx = tmpCtx();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-'));
    const live = new Set<string>();
    const calls: string[][] = [];
    setTmuxExec(async (_b, a): Promise<ExecResult> => {
      calls.push(a);
      if (a[0] === 'new-session') live.add(a[3]);
      if (a[0] === 'has-session') return { code: live.has(a[2].slice(1)) ? 0 : 1, stdout: '', stderr: '' };
      if (a[0] === 'list-panes') return { code: 0, stdout: [...live].map((x) => `${x}\t${Math.floor(Date.now() / 1000)}\t0\t2.1.332\t0`).join('\n'), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const cfg = { ...terminalsConfig({}), tmuxBin: '/fake/tmux', repoRoots: [], consoleDev: { ...terminalsConfig({}).consoleDev, cwd: home, autoStart: false } };
    // The incident's folder lives under the test data dir (tmp), so "home" is the tmp root here.
    const terminals = new Terminals(ctx.store.db, cfg, () => {}, fs.realpathSync(os.tmpdir()));
    const root = ctx.store.insertIssue({ source: 'fire', external_id: '1795966416.524729', title: 'Asks to check One8 asap', merchant: 'One8' })!;
    const member = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30595', title: '[P1] Too Many Auto Refunds', parent_id: root })!;
    const other = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30598', title: '[P1] Nector failing' })!;
    return { ctx, sessions: new Sessions(ctx, terminals), calls, root, member, other };
  }
  const prompt = (calls: string[][]) => calls.filter((c) => c[0] === 'new-session').map((c) => c.find((x) => x.startsWith('OC_PROMPT='))!);
  const system = (calls: string[][]) => calls.filter((c) => c[0] === 'new-session').map((c) => c.find((x) => x.startsWith('OC_SYSTEM='))!);

  it("a member's work starts its incident's session, whose first prompt lists the member and asks one reply each", async () => {
    const { sessions, calls, root, member } = await setup();
    await sessions.startIssue(member);
    expect(prompt(calls)).toHaveLength(1);
    // One short visible line; the incident's items and the rules are in the system prompt.
    expect(prompt(calls)[0]).toBe('OC_PROMPT=Investigate #fire post 1795966416.524729 — Asks to check One8 asap. Incident with 1 more item: CHECKOUT-30595.');
    expect(system(calls)[0]).toContain(`#${member} · Jira CHECKOUT-30595`);
    expect(system(calls)[0]).toContain('NEEDS ITS OWN REPLY');
    expect(sessions.issueRow(member)!.id).toBe(sessions.issueRow(root)!.id);
  });

  it('propose_reply / set_status target a member with `issue`', async () => {
    const { ctx, sessions, root, member } = await setup();
    const reply = { ...GOOD_RESULT, draft: { channel: 'jira', target: 'CHECKOUT-30595', text: 'one8 sold out; refunds went through.' } };
    await sessions.mcp({ type: 'issue', id: root }, 'propose_reply', { ...reply, issue: member });
    expect(ctx.store.getIssue(member)).toMatchObject({ state: 'ready', draft_text: 'one8 sold out; refunds went through.' });
    expect(ctx.store.getIssue(root)!.state).toBe('new');
    await sessions.mcp({ type: 'issue', id: root }, 'set_status', { issue: member, state: 'joined', note: 'covered by the thread reply' });
    expect(ctx.store.getIssue(member)!.state).toBe('joined');
    await expect(sessions.mcp({ type: 'issue', id: root }, 'set_status', { issue: 999, state: 'done', note: 'x' })).rejects.toThrow(/No console issue #999/);
  });

  it('a repeat alert joins an earlier issue with `incident`: it becomes that incident\'s member, joined (#84)', async () => {
    const { ctx, sessions, root, other } = await setup();
    const repeat = ctx.store.insertIssue({ source: 'health', external_id: '1796796840.367249', title: 'Plum payment method API failure' })!;
    await sessions.mcp({ type: 'issue', id: repeat }, 'set_status', { state: 'joined', incident: other, note: 'same cause as the 7 Dec alert' });
    expect(ctx.store.getIssue(repeat)).toMatchObject({ parent_id: other, state: 'joined', state_note: 'same cause as the 7 Dec alert' });
    // Still refused with no incident to join; joining itself or an issue with its own members is refused too.
    const lone = ctx.store.insertIssue({ source: 'health', external_id: '1796796840.9', title: 'x' })!;
    await expect(sessions.mcp({ type: 'issue', id: lone }, 'set_status', { state: 'joined', note: 'x' })).rejects.toThrow(/join/);
    await expect(sessions.mcp({ type: 'issue', id: lone }, 'set_status', { state: 'joined', incident: lone, note: 'x' })).rejects.toThrow(/join/);
    await expect(sessions.mcp({ type: 'issue', id: root }, 'set_status', { state: 'joined', incident: other, note: 'x' })).rejects.toThrow(/join/);
  });

  it('any session settles other console issues: card with a 3rd Party Issue close, the issue\'s own session told to stand down', async () => {
    const { ctx, sessions, calls, member, other } = await setup();
    await sessions.startIssue(other); // CHECKOUT-30598 has its own running session
    calls.length = 0;
    const nector = { type: 'session' as const, id: 9 };
    // A plain session sees the console's issues …
    const list = await sessions.mcp(nector, 'console_issues', {}) as { id: number; key: string; state: string; session: string | null }[];
    expect(list.map((x) => [x.id, x.key, x.state])).toEqual(expect.arrayContaining([[other, 'CHECKOUT-30598', 'investigating'], [member, 'CHECKOUT-30595', 'new']]));
    expect(list.find((x) => x.id === other)!.session).toBe('checkout-30598');
    // … must name the issue …
    await expect(sessions.mcp(nector, 'set_status', { state: 'done', note: 'x' })).rejects.toThrow(/Give `issue`/);
    // … and puts the close card on it: Not an Issue with resolution 3rd Party Issue.
    const close = { ...GOOD_RESULT, verdict: 'not_ours', recommended_action: 'close_alert', resolution: 'third_party', signal_recovered: true,
      draft: { channel: 'jira', target: 'CHECKOUT-30598', text: 'Nector timed out from 21:30 IST; disabled for all Nector merchants.' } };
    await sessions.mcp(nector, 'propose_reply', { ...close, issue: other });
    const i = ctx.store.getIssue(other)!;
    expect(i).toMatchObject({ state: 'ready', draft_text: close.draft.text });
    expect(plannedAction(i, JSON.parse(i.result_json!))).toMatchObject({ action: 'jira_comment_close_third_party', note: 'Comment on CHECKOUT-30598, then close as Not an Issue (resolution 3rd Party Issue)' });
    // The issue's own session got one typed line telling it to stand down.
    const typed = calls.filter((c) => c[0] === 'set-buffer').map((c) => c.at(-1));
    expect(typed).toEqual(['Console note: session 9 has taken over CHECKOUT-30598 (it proposed its reply). Do not propose, post or set status for it; stop work on it unless the user asks.']);
    // A member with no session of its own: settled silently.
    calls.length = 0;
    await sessions.mcp(nector, 'set_status', { issue: member, state: 'done', note: 'same Nector outage; closed with CHECKOUT-30598' });
    expect(ctx.store.getIssue(member)!.state).toBe('done');
    expect(calls.filter((c) => c[0] === 'set-buffer')).toEqual([]);
    expect((await sessions.mcp(nector, 'console_issues', {}) as { id: number }[]).map((x) => x.id)).not.toContain(member);
    // all: closed ones come without findings unless `match` narrows the list (#122: 188,000 characters in one call)
    ctx.store.updateIssue(member, { result_json: JSON.stringify(GOOD_RESULT) });
    const listed = async (args: object) => (await sessions.mcp(nector, 'console_issues', { all: true, ...args }) as { id: number; findings: unknown }[]).find((x) => x.id === member);
    expect(await listed({})).toMatchObject({ findings: null });
    expect(await listed({ match: GOOD_RESULT.summary.slice(0, 12).toUpperCase() })).toMatchObject({ findings: { summary: GOOD_RESULT.summary } });
    expect(await listed({ match: 'no such thing' })).toBeUndefined();
    // a done issue is not another session's to reopen (#31: a posted FIRE reply was set back to waiting)
    await expect(sessions.mcp(nector, 'set_status', { issue: member, state: 'waiting', note: 'x' })).rejects.toThrow(/is done .* leave it/);
    // the list carries each issue's findings, so causes are matched on them, not on titles
    const withFindings = await sessions.mcp(nector, 'console_issues', {}) as { id: number; findings: { summary: string; cause: string | null } | null; taken_over_by: unknown }[];
    expect(withFindings.find((x) => x.id === other)).toMatchObject({ findings: { summary: GOOD_RESULT.summary, cause: GOOD_RESULT.cause }, taken_over_by: 9 });
  });

  it('issues a session took over wrap up once, in that session, after the last one closes — not in their own sessions', async () => {
    const { ctx, sessions, root, other } = await setup();
    const nector = { type: 'session' as const, id: 9 };
    await sessions.mcp(nector, 'set_status', { issue: other, state: 'done', note: 'Nector outage; closed in Jira' });
    expect(ctx.store.getIssue(other)!.handled_by).toBe(9);
    const w = new Wrapup(ctx);
    w.handlerQuietMs = 0;
    const own: number[] = [];
    const handler: [number, number[], string][] = [];
    w.inSession = async (id) => { own.push(id); return true; };
    w.inHandler = async (t, issues, how) => { handler.push([t, issues.map((x) => x.id), how]); return true; };
    // root is also taken over by session 9 but still open: no wrap-up yet
    await sessions.mcp(nector, 'propose_reply', { ...GOOD_RESULT, issue: root, draft: null, recommended_action: 'reply_thread' });
    await w.request(other, false);
    expect(handler).toEqual([]);
    ctx.store.transition(root, 'done', 'same outage');
    for (const c of ctx.store.children(root)) ctx.store.transition(c.id, 'done', 'same outage');
    await w.request(root, false);
    await w.request(other, false); // already wrapped: not again
    expect(handler).toEqual([[9, [root, other], 'same outage']]);
    expect(own).toEqual([]);
    expect(ctx.store.getIssue(other)!.wrapup_status).toBe('in_session');
    // A Retry right after the send says so instead of typing it again (feedback #34: three clicks, three wrap-ups) …
    w.nameOf = () => 'nector-issue-checking';
    expect(await w.request(other, true)).toEqual({ sent: false, message: expect.stringMatching(/^Already sent to nector-issue-checking \d+ s ago/) });
    expect(handler).toHaveLength(1);
    // … and after the guard window, Retry redoes the whole batch in that session.
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + RESEND_GUARD_MS + 1000);
    try {
      expect(await w.request(other, true)).toEqual({ sent: true, message: 'Sent to nector-issue-checking for 2 issues.' });
    } finally { spy.mockRestore(); }
    expect(handler.at(-1)).toEqual([9, [root, other], 'Nector outage; closed in Jira']);
  });

  it('a batch of set_status closes types ONE wrap-up after the session goes quiet (#35 #39 #57)', async () => {
    const { ctx, sessions, root, other } = await setup();
    const nector = { type: 'session' as const, id: 9 };
    const w = new Wrapup(ctx);
    w.handlerQuietMs = 30;
    ctx.store.afterTransition = (row, from) => w.onTransition(row, from);
    const handler: number[][] = [];
    w.inHandler = async (_t, issues) => { handler.push(issues.map((x) => x.id)); return true; };
    for (const c of ctx.store.children(root)) await sessions.mcp(nector, 'set_status', { issue: c.id, state: 'done', note: 'same outage' });
    await sessions.mcp(nector, 'set_status', { issue: root, state: 'done', note: 'same outage' });
    await sessions.mcp(nector, 'set_status', { issue: other, state: 'done', note: 'same outage' });
    expect(handler).toEqual([]);
    await new Promise((r) => setTimeout(r, 80));
    expect(handler).toEqual([[root, other]]);
  });

  it('GitHub issues a session settled wrap up in checkout-dev with no grading (#35 #39)', () => {
    const gh = handlerWrapupPrompt([{ id: 4, source: 'github', external_id: 'GoKwik/security-vulnerabilities#16' }], 'closed');
    expect(gh).toContain('checkout-dev');
    expect(gh).not.toMatch(/Grade|checkout-oncall/);
    const mixed = handlerWrapupPrompt([{ id: 4, source: 'github', external_id: 'GoKwik/x#1' }, { id: 5, source: 'jira', external_id: 'CHECKOUT-1' }], 'closed');
    expect(mixed).toContain('list_investigations source jira:CHECKOUT-1');
    expect(mixed).toContain('GoKwik/x#1: no grading, lessons go to checkout-dev');
  });

  it("the taken-over wrap-up grades every record on those tickets and reads their own sessions' conversations", () => {
    const line = handlerWrapupPrompt([
      { id: 4, source: 'jira', external_id: 'CHECKOUT-30598', transcript: '/p/issues-4/abc.jsonl' },
      { id: 5, source: 'jira', external_id: 'CHECKOUT-30599', transcript: null },
    ], 'Posted and verified');
    expect(line).toContain('(CHECKOUT-30598, CHECKOUT-30599) are done — Posted and verified.');
    expect(line).toContain('every recorded one on these tickets (list_investigations source jira:CHECKOUT-30598 / jira:CHECKOUT-30599');
    expect(line).toContain('L1 only');
    expect(line).toContain('(CHECKOUT-30598: /p/issues-4/abc.jsonl)');
    expect(line).toContain('commit the checkout-oncall skill once');
  });

  it('"waiting" needs findings on the page first (CHECKOUT-30597 showed only a terminal)', async () => {
    const { ctx, sessions, other } = await setup();
    await expect(sessions.mcp({ type: 'issue', id: other }, 'set_status', { state: 'waiting', note: 'Nector still timing out' })).rejects.toThrow(/propose_reply/);
    const wait = { ...GOOD_RESULT, recommended_action: 'wait', draft: null, blocker: { kind: 'tool_down', detail: 'Nector API still timing out' } };
    await sessions.mcp({ type: 'issue', id: other }, 'propose_reply', wait);
    expect(ctx.store.getIssue(other)!.state).toBe('waiting');
    expect(ctx.store.getIssue(other)!.state_note).toBe('Blocked — a system is down: Nector API still timing out');
    await expect(sessions.mcp({ type: 'issue', id: other }, 'set_status', { state: 'waiting', note: 'x' })).rejects.toThrow(/real blocker/);
    await sessions.mcp({ type: 'issue', id: other }, 'set_status', { state: 'waiting', note: 'still timing out at 23:10', blocker: 'tool_down' });
    expect(ctx.store.getIssue(other)!.state_note).toBe('still timing out at 23:10');
  });

  it('"wait" needs a real blocker; someone else owning the ticket is not one (2 Dec)', async () => {
    const { sessions, other } = await setup();
    const base = { ...GOOD_RESULT, recommended_action: 'wait', draft: null };
    await expect(sessions.mcp({ type: 'issue', id: other }, 'propose_reply', base)).rejects.toThrow(/real blocker/);
    await expect(sessions.mcp({ type: 'issue', id: other }, 'propose_reply', { ...base, blocker: { kind: 'awaiting_answer', detail: 'Assigned to Sathwik; he owns the fix' } })).rejects.toThrow(/not a blocker/);
    await sessions.mcp({ type: 'issue', id: other }, 'propose_reply', { ...base, blocker: { kind: 'needs_you', detail: 'Run bulk_insert.sh with the merchant key, then approve' } });
  });

  it('wrap-up runs once per incident, after every item in it is closed', async () => {
    const { ctx, root, member } = await setup();
    const w = new Wrapup(ctx);
    const sent: number[] = [];
    w.inSession = async (id) => { sent.push(id); return true; };
    for (const id of [root, member]) { ctx.store.transition(id, 'investigating'); ctx.store.transition(id, 'waiting'); }
    ctx.store.transition(root, 'done', 'Posted and verified');
    await w.request(root, false);
    expect(sent).toEqual([]); // the member is still open
    ctx.store.transition(member, 'done', 'Posted and verified');
    await w.request(member, false);
    expect(sent).toEqual([root]);
  });

  it('Approve all posts in order and stops at the first item that does not finish', async () => {
    const { ctx, root, member } = await setup();
    ctx.config.executor.live = true;
    const draft = (key: string) => ({ ...GOOD_RESULT, draft: { channel: 'jira', target: key, text: `reply for ${key}` } });
    const rootJira = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30593', title: 'Unable to claim inventory' })!;
    ctx.store.setParent(member, rootJira);
    for (const [id, key] of [[rootJira, 'CHECKOUT-30593'], [member, 'CHECKOUT-30595']] as const) {
      ctx.store.transition(id, 'investigating');
      ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(draft(key)), inv_version: 1, draft_text: `reply for ${key}` });
    }
    // Every Jira step errors: the first item fails, so the second must never be touched.
    const calls = fakeClaude((c: FakeCall) => { const t = c.args[c.args.indexOf('--allowedTools') + 1]; return [init([t]), toolUse(t, {}), toolResult('boom', 'tu1', true), result('{}')]; });
    expect(approveAll(ctx, rootJira).items).toEqual([rootJira, member]);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls.every((c) => c.prompt.includes('CHECKOUT-30593'))).toBe(true);
    expect(ctx.store.getIssue(member)!.state).toBe('ready');
    expect(ctx.store.getIssue(member)!.state_note).toMatch(/didn't finish first/);
    void root;
  });
});

describe('KwikScout stage (DESIGN.md)', () => {
  const line = (o: object) => JSON.stringify(o);
  const use = (id: string, name: string, input: object) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const res = (id: string, text: string) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } });
  const OPS = 'mcp__plugin_kwikscout_kwik-ops__';
  it('reads reserve → record → grade from the session, ignoring search results that mention other INVs', () => {
    const st = new TranscriptState();
    st.feed([
      use('a', OPS + 'search_investigations', { query: 'one8' }), res('a', '[{"label":"INV-2026-11-29-002"}]'),
      use('b', OPS + 'reserve_investigation', { source: 'jira:CHECKOUT-30595' }), res('b', '{"id":1656,"label":"INV-2026-11-29-011"}'),
    ].join('\n'));
    expect(kwikStage(st.items)).toEqual({ stage: 'reserved', label: 'INV-2026-11-29-011', verdict: null, grade: null });
    st.feed([
      use('c', OPS + 'record_investigation', { id: 1656, verdict: 'NOT_AN_ISSUE' }), res('c', '{"label":"INV-2026-11-29-011"}'),
      use('d', OPS + 'grade_investigation', { label: 'INV-2026-11-29-011', assessment: 'correct' }), res('d', '{"label":"INV-2026-11-29-011","verdict_grade":"correct"}'),
    ].join('\n'));
    expect(kwikStage(st.items)).toEqual({ stage: 'graded', label: 'INV-2026-11-29-011', verdict: 'NOT_AN_ISSUE', grade: 'correct' });
  });

  it('an earlier recorded record the session looks up (get_investigation) counts as its record (#83: INV-2026-12-08-005)', () => {
    const st = new TranscriptState();
    st.feed([
      use('a', OPS + 'get_investigation', { label: 'INV-2026-12-08-005' }),
      res('a', '{"id":1802,"label":"INV-2026-12-08-005","status":"recorded","verdict_grade":null,"verdict":"NOT_AN_ISSUE"}'),
    ].join('\n'));
    expect(kwikStage(st.items)).toEqual({ stage: 'recorded', label: 'INV-2026-12-08-005', verdict: 'NOT_AN_ISSUE', grade: null });
    st.feed([use('b', OPS + 'get_investigation', { label: 'INV-2026-12-01-001' }), res('b', '{"label":"INV-2026-12-01-001","status":"reserved"}')].join('\n'));
    expect(kwikStage(st.items).label).toBe('INV-2026-12-08-005'); // a reserved one looked up doesn't replace it
  });

  it("a record its owner resumed (grade answers 'in progress') is open again: no grade to chase (#103, INV-2026-12-10-016)", () => {
    const st = new TranscriptState();
    const err = (id: string, text: string) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: [{ type: 'text', text }] }] } });
    st.feed([
      use('a', OPS + 'record_investigation', { label: 'INV-2026-12-10-016', verdict: 'NOT_AN_ISSUE' }), res('a', '{"label":"INV-2026-12-10-016"}'),
      use('b', OPS + 'grade_investigation', { label: 'INV-2026-12-10-016' }), err('b', 'INV-2026-12-10-016 is in progress: it can be graded once it is recorded'),
    ].join('\n'));
    expect(kwikStage(st.items).stage).toBe('reserved');
  });

  it('a taken-over issue turns graded when the handling session graded its record (other labels ignored)', () => {
    const own = { stage: 'recorded' as const, label: 'INV-2026-11-29-015', verdict: 'NOT_AN_ISSUE', grade: null };
    const h = new TranscriptState();
    h.feed([
      use('x', OPS + 'grade_investigation', { label: 'INV-2026-11-29-014', assessment: 'correct' }), res('x', '{"label":"INV-2026-11-29-014","verdict_grade":"correct"}'),
    ].join('\n'));
    expect(withGradesFrom(own, h.items)).toEqual(own);
    h.feed(use('y', OPS + 'grade_investigation', { label: 'INV-2026-11-29-015', assessment: 'correct' }) + '\n' + res('y', '{"label":"INV-2026-11-29-015","verdict_grade":"correct"}'));
    expect(withGradesFrom(own, h.items)).toEqual({ ...own, stage: 'graded', grade: 'correct' });
  });
});
