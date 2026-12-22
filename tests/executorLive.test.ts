import { afterEach, describe, expect, it } from 'vitest';
import { setSpawner } from '../server/claude.ts';
import { commentMatches, formatProblems, pickLookedUpUser, resolveMentions, ticketPeople, slackPostedTs, parseSlackReadBack, adfText, approve, ApprovalError, canonical, finishApproval, nextHop, transitionsOf, commentDoc, mentionNames, parseJiraReadBack, planSteps, verificationPasses } from '../server/executor.ts';
import { executorFlags } from '../server/toolPolicy.ts';
import { argAfter, fakeClaude, GOOD_RESULT, init, result, settle, tmpCtx, toolResult, toolUse, type FakeCall } from './helpers.ts';

afterEach(() => setSpawner(null));

// These tests exercise the live path against a FAKE claude only. executor.live stays false by default.
const TEXT = GOOD_RESULT.draft.text;
const ATL = 'mcp__claude_ai_Atlassian__';

function liveReady() {
  const ctx = tmpCtx();
  ctx.config.executor.live = true;
  const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'Too many auto refunds' })!;
  ctx.store.transition(id, 'investigating');
  ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(GOOD_RESULT), inv_version: 1, draft_text: TEXT });
  return { ctx, id };
}

const plannedInput = (c: FakeCall) => JSON.parse(c.prompt.slice(c.prompt.indexOf('{')));
const tool = (c: FakeCall) => argAfter(c, '--allowedTools');
const adf = (t: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });
// The real getJiraIssue result wraps the issue in issues.nodes[] (seen live on 2026-11-29).
const jiraIssue = (comment: string | null, status = 'Not an Issue', resolution: string | null = 'Leading Indicators', body: unknown = null) =>
  JSON.stringify({ issues: { nodes: [{ key: 'CHECKOUT-1', fields: {
    status: { name: status }, resolution: resolution ? { name: resolution } : null,
    reporter: { accountId: 'acc-arun', displayName: 'Arun Tandon' },
    comment: { comments: comment || body ? [{ id: '10001', body: body ?? adf(comment!) }] : [] },
  } }] } });

/** getTransitionsForJiraIssue's result offering these transition names (ids t-<name>). */
const offering = (...names: string[]) => JSON.stringify({ transitions: names.map((n) => ({ id: `t-${n}`, name: n, isAvailable: true })) });

/** A well-behaved fake: makes exactly the planned call; the read-back returns `readBack`; Jira offers `offers`. */
const honest = (readBack: string, offers = offering('Not an Issue', 'Complete')) => (c: FakeCall) => [
  init([tool(c)]),
  toolUse(tool(c), plannedInput(c)),
  toolResult(tool(c) === ATL + 'getJiraIssue' ? readBack : tool(c) === ATL + 'getTransitionsForJiraIssue' ? offers : 'ok'),
  result('{"ok": true}'),
];


describe('live executor (fake claude)', () => {
  it('runs each planned step with only its tool, then verifies by an independent read', async () => {
    const { ctx, id } = liveReady();
    const calls = fakeClaude(honest(jiraIssue(TEXT)));
    const { approvalId } = approve(ctx, id, { action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(calls.map(tool)).toEqual(['editJiraIssue', 'addCommentToJiraIssue', 'getTransitionsForJiraIssue', 'transitionJiraIssue', 'editJiraIssue', 'getJiraIssue'].map((t) => ATL + t));
    expect(plannedInput(calls[3]).transition).toEqual({ id: 't-Not an Issue' });
    for (const c of calls) expect(argAfter(c, '--tools')).toBe('');
    expect(ctx.store.getApproval(approvalId)!.status).toBe('done');
    expect(ctx.store.getIssue(id)!.state).toBe('done');
  });

  it('stays approved (executing) while any step runs, and goes to done only after every run it started is closed (#2)', async () => {
    const { ctx, id } = liveReady();
    fakeClaude(honest(jiraIssue(TEXT)));
    const statesAtStart: string[] = [];
    const startRun = ctx.store.startRun.bind(ctx.store);
    ctx.store.startRun = (r) => { if (r.owner_id === id) statesAtStart.push(ctx.store.getIssue(id)!.state); return startRun(r); };
    let runningAtDone: number | null = null;
    ctx.store.afterTransition = (row) => {
      if (row.id === id && row.state === 'done') {
        runningAtDone = (ctx.store.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE owner_type = 'issue' AND owner_id = ? AND (status = 'running' OR ended_at IS NULL)").get(id) as { n: number }).n;
      }
    };
    approve(ctx, id, { action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(statesAtStart).toHaveLength(6);
    expect(new Set(statesAtStart)).toEqual(new Set(['approved']));
    expect(ctx.store.getIssue(id)!.state).toBe('done');
    expect(runningAtDone).toBe(0);
  });

  it('kills a step whose call input differs from the plan (e.g. edited text)', async () => {
    const { ctx, id } = liveReady();
    const calls = fakeClaude((c) => {
      const input = plannedInput(c);
      if (tool(c) === ATL + 'addCommentToJiraIssue') input.commentBody = 'something else';
      return [init([tool(c)]), toolUse(tool(c), input), toolResult('ok'), result('{"ok": true}')];
    });
    const { approvalId } = approve(ctx, id, { action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(calls.kills).toContain('SIGTERM');
    const r = JSON.parse(ctx.store.getApproval(approvalId)!.result!);
    expect(r.steps.map((s: { ok: boolean }) => s.ok)).toEqual([true, false]);
    expect(r.steps[1].detail).toMatch(/input differs/);
    expect(calls.map(tool)).not.toContain(ATL + 'transitionJiraIssue');
    expect(ctx.store.getIssue(id)!.state).toBe('partial');
  });

  it('never trusts the model saying ok without the tool call', async () => {
    const { ctx, id } = liveReady();
    fakeClaude((c) => [init([tool(c)]), result('{"ok": true, "detail": "done"}')]);
    const { approvalId } = approve(ctx, id, { action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    const r = JSON.parse(ctx.store.getApproval(approvalId)!.result!);
    expect(r.steps).toEqual([{ what: 'Assign to me', ok: false, detail: expect.stringMatching(/no tool call/) }]);
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
  });

  it('treats a tool error as failure', async () => {
    const { ctx, id } = liveReady();
    fakeClaude((c) => [init([tool(c)]), toolUse(tool(c), plannedInput(c)), toolResult('403 Forbidden', 'tu1', true), result('{"ok": true}')]);
    const { approvalId } = approve(ctx, id, { action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(JSON.parse(ctx.store.getApproval(approvalId)!.result!).steps[0].detail).toMatch(/tool error: 403/);
  });

  it('is not done when the read-back lacks the comment or the final status', async () => {
    for (const readBack of [jiraIssue(null), jiraIssue(TEXT, 'New', null), jiraIssue('a different comment')]) {
      const { ctx, id } = liveReady();
      fakeClaude(honest(readBack));
      approve(ctx, id, { action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
      await settle(ctx);
      expect(ctx.store.getIssue(id)!.state).toBe('partial');
    }
  });
});

describe('extra-call enforcement', () => {
  it('a second call to the same tool fails the step', async () => {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'x' })!;
    ctx.store.transition(id, 'investigating');
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify({ ...GOOD_RESULT, recommended_action: 'reply_thread' }), inv_version: 1, draft_text: TEXT });
    fakeClaude((c) => [init([tool(c)]), toolUse(tool(c), plannedInput(c), 'a'), toolResult('ok', 'a'), toolUse(tool(c), plannedInput(c), 'b'), toolResult('ok', 'b'), result('{"ok": true}')]);
    const { approvalId } = approve(ctx, id, { action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(JSON.parse(ctx.store.getApproval(approvalId)!.result!).steps[0].detail).toMatch(/more than one tool call/);
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
  });

  it('a call to a different tool fails the step', async () => {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'x' })!;
    ctx.store.transition(id, 'investigating');
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify({ ...GOOD_RESULT, recommended_action: 'reply_thread' }), inv_version: 1, draft_text: TEXT });
    fakeClaude((c) => [init([tool(c)]), toolUse(ATL + 'transitionJiraIssue', {}), result('{"ok": true}')]);
    const { approvalId } = approve(ctx, id, { action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(JSON.parse(ctx.store.getApproval(approvalId)!.result!).steps[0].detail).toMatch(/unexpected tool/);
  });
});

describe('read-back parsing', () => {
  it('extracts text from ADF and compares whitespace-insensitively', () => {
    expect(adfText(adf('hello world'))).toBe('hello world\n');
    const v = parseJiraReadBack([{ type: 'text', text: jiraIssue('one8 ran  out\nof stock.') }], 'one8 ran out of stock.');
    expect(v).toEqual({ commentFound: true, commentId: '10001', status: 'Not an Issue', resolution: 'Leading Indicators' });
    expect(parseJiraReadBack('not json', 'x').error).toBeTruthy();
  });

  it('a closed ticket passes on its status category (the Complete transition lands in status Done)', () => {
    const real = JSON.stringify({ issues: { nodes: [{ fields: { status: { name: 'Done', statusCategory: { key: 'done' } }, resolution: { name: 'Information Added' }, comment: { comments: [{ id: '704383', body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'acc', text: '@Arun Tandon' } }, { type: 'text', text: ' Only one.' }] }] } }] } } }] } });
    const v = parseJiraReadBack(real, '[~Arun Tandon] Only one.');
    expect(v).toMatchObject({ commentFound: true, commentId: '704383', closed: true });
    expect(verificationPasses('jira_comment_close_sr', v)).toBe(true);
    expect(verificationPasses('jira_comment_close_sr', { ...v, resolution: 'Won\'t Do' })).toBe(false);
    expect(verificationPasses('jira_comment_close_sr', { ...v, closed: false, status: 'In Development' })).toBe(false);
  });

  it('requires the right final state per action', () => {
    const ok = { commentFound: true, status: 'Not an Issue', resolution: 'Leading Indicators' };
    expect(verificationPasses('jira_comment_close_alert', ok)).toBe(true);
    expect(verificationPasses('jira_comment_close_alert', { ...ok, resolution: null })).toBe(false);
    expect(verificationPasses('jira_comment_close_sr', ok)).toBe(false);
    expect(verificationPasses('jira_comment', { ...ok, status: 'New' })).toBe(true);
    expect(verificationPasses('jira_comment', { ...ok, commentFound: false })).toBe(false);
  });

  it('compares inputs independent of key order', () => {
    expect(canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'x' } })).toBe(canonical({ a: { c: 'x', d: [1, { x: 1, y: 2 }] }, b: 1 }));
    expect(canonical({ a: 'x' })).not.toBe(canonical({ a: 'y' }));
  });
});

describe('read-back asks for comments', () => {
  it('the read-back call requests status, resolution and comments as ADF', async () => {
    const { ctx, id } = liveReady();
    const calls = fakeClaude(honest(jiraIssue(TEXT)));
    approve(ctx, id, { action: 'jira_comment_close_alert', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    const rb = calls.find((c) => tool(c) === ATL + 'getJiraIssue')!;
    expect(plannedInput(rb)).toMatchObject({ fields: ['status', 'resolution', 'comment'], responseContentFormat: 'adf' });
  });
});

describe('@mentions', () => {
  const T = '[~Arun Tandon] Only one shopper was redirected.\n\nNothing else to do.';
  it('finds [~Name] tags', () => {
    expect(mentionNames(T)).toEqual(['Arun Tandon']);
    expect(mentionNames('no tags here')).toEqual([]);
  });

  it('builds an ADF comment with a real mention, or plain @Name when the account is unknown', () => {
    const doc = commentDoc(T, { 'arun tandon': 'acc-arun' });
    expect(doc.content[0].content?.[0]).toEqual({ type: 'mention', attrs: { id: 'acc-arun', text: '@Arun Tandon' } });
    expect(doc.content).toHaveLength(2);
    expect(adfText(commentDoc(T, {}))).toContain('@Arun Tandon Only one');
    expect(adfText(commentDoc(T, {}))).not.toContain('[~');
  });

  it('plans the comment as ADF only when there are tags', () => {
    const tagged = planSteps('jira_comment', 'CHECKOUT-1', T, { 'arun tandon': 'acc-arun' })[0];
    expect(tagged.input.contentFormat).toBe('adf');
    expect(JSON.parse(tagged.input.commentBody as string).type).toBe('doc');
    expect(planSteps('jira_comment', 'CHECKOUT-1', 'plain')[0].input).toEqual({ cloudId: 'gokwik.atlassian.net', issueIdOrKey: 'CHECKOUT-1', commentBody: 'plain' });
  });

  it('URLs become real links (CHECKOUT-30719: the PR line posted as plain text)', () => {
    const doc = commentDoc('Fixed.\nPR: https://github.com/GoKwik/reports/pull/183.', {});
    expect(doc.content[0].content).toContainEqual({ type: 'text', text: 'https://github.com/GoKwik/reports/pull/183', marks: [{ type: 'link', attrs: { href: 'https://github.com/GoKwik/reports/pull/183' } }] });
    expect(adfText(doc)).toContain('pull/183.');
    expect(planSteps('jira_comment', 'CHECKOUT-1', 'PR: https://x.io/1')[0].input.contentFormat).toBe('adf');
  });

  // CHECKOUT-30743 (5 Dec): the requester "Deepak" was only a commenter (reporter = Genie bot).
  const ticket = JSON.stringify({ issues: { nodes: [{ fields: {
    reporter: { accountId: 'acc-genie', displayName: 'Genie' }, assignee: { accountId: 'acc-rajath', displayName: 'Rajath Shetty' },
    comment: { comments: [
      { author: { accountId: 'acc-dj', displayName: 'Deepak' }, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'acc-amit', text: '@Amit Kumar' } }] }] } },
      { author: { accountId: 'acc-ap', displayName: 'anil.patel@example.co' }, body: 'x' },
    ] },
  } }] } });
  it('finds tagged people among commenters and people they tagged, by full name, first name or email name', () => {
    const people = ticketPeople(ticket);
    expect(resolveMentions(['Deepak', 'Amit', 'anil.patel', 'Rajath Shetty', 'Nobody'], people))
      .toEqual({ accounts: { deepak: 'acc-dj', amit: 'acc-amit', 'anil.patel': 'acc-ap', 'rajath shetty': 'acc-rajath' }, missing: ['Nobody'] });
    expect(resolveMentions(['Arun'], { 'arun jain': 'a', 'arun tandon': 'b' }).missing).toEqual(['Arun']);
  });

  it('picks the looked-up user only when it is unambiguous', () => {
    expect(pickLookedUpUser(JSON.stringify([{ accountId: 'a', displayName: 'Deepak', active: true }]), 'Deepak')).toBe('a');
    expect(pickLookedUpUser(JSON.stringify({ users: [{ accountId: 'a', displayName: 'Arun Jain' }, { accountId: 'b', displayName: 'Arun Tandon' }] }), 'Arun')).toBeNull();
    expect(pickLookedUpUser(JSON.stringify([{ accountId: 'a', displayName: 'X Y' }, { accountId: 'b', displayName: 'Arun' }]), 'arun')).toBe('b');
  });

  it('finds a person whose Jira display name is their email, and reads their tag back either way', () => {
    // CHECKOUT-31029, 17 Dec: Jira search returns several people; Anil Patel's display name is their email address.
    const found = JSON.stringify({ data: { users: { users: [{ accountId: 's', displayName: 'Suresh Patel' }, { accountId: 'ap', displayName: 'anil.patel@example.co' }, { accountId: 'k', displayName: 'anil kumar' }] } } });
    expect(pickLookedUpUser(found, 'Anil Patel')).toBe('ap');
    expect(pickLookedUpUser(found, 'Anil')).toBeNull();
    expect(resolveMentions(['Anil Patel'], ticketPeople(ticket)).accounts).toEqual({ 'anil patel': 'acc-ap' });
    for (const shown of ['@Anil Patel', '@anil.patel@example.co']) {
      const body = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'ap', text: shown } }, { type: 'text', text: ' Done.' }] }] };
      expect(commentMatches(body, '[~Anil Patel] Done.')).toBe(true);
      expect(commentMatches(body, '[~Anil Patel] Not this.')).toBe(false);
      expect(formatProblems(body, '[~Anil Patel] Done.')).toEqual([]);
    }
  });

  it('the read-back flags a tag that posted as plain text and a URL that is not a link', () => {
    const text = '[~Deepak] done\nPR: https://github.com/GoKwik/x/pull/1';
    expect(formatProblems(adf('@Deepak done PR: https://github.com/GoKwik/x/pull/1'), text)).toEqual(['@Deepak is plain text, not a mention', 'https://github.com/GoKwik/x/pull/1 is not a link']);
    expect(formatProblems(commentDoc(text, { deepak: 'acc-dj' }), text)).toEqual([]);
    expect(verificationPasses('jira_comment', { commentFound: true, status: 'New', resolution: null, formatProblems: ['x'] })).toBe(false);
  });

  it('live: a tag nobody resolves stops the post before anything goes out', async () => {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const T2 = '[~Nobody Here] done.';
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 't' })!;
    ctx.store.transition(id, 'investigating');
    const r = { ...GOOD_RESULT, recommended_action: 'reply_thread', draft: { ...GOOD_RESULT.draft, text: T2 } };
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(r), inv_version: 1, draft_text: T2 });
    const calls = fakeClaude((c) => {
      const out = tool(c) === ATL + 'getJiraIssue' ? ticket : tool(c) === ATL + 'lookupJiraAccountId' ? '[]' : 'ok';
      return [init([tool(c)]), toolUse(tool(c), plannedInput(c)), toolResult(out), result('{"ok": true}')];
    });
    const { approvalId } = approve(ctx, id, { action: 'jira_comment', target: 'CHECKOUT-1', text: T2, inv_version: 1 });
    await settle(ctx);
    expect(calls.map(tool)).toEqual([ATL + 'getJiraIssue', ATL + 'lookupJiraAccountId']);
    expect(ctx.store.getApproval(approvalId)!.status).toBe('failed');
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
  });

  it('live: looks up the tagged person on the ticket, posts a real mention, and verifies it', async () => {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 't' })!;
    ctx.store.transition(id, 'investigating');
    const r = { ...GOOD_RESULT, recommended_action: 'reply_thread', draft: { ...GOOD_RESULT.draft, text: T } };
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(r), inv_version: 1, draft_text: T });
    let posted: unknown = null;
    const calls = fakeClaude((c) => {
      const input = plannedInput(c);
      if (tool(c) === ATL + 'addCommentToJiraIssue') posted = JSON.parse(input.commentBody);
      const out = tool(c) === ATL + 'getJiraIssue' ? jiraIssue(null, 'New', null, posted) : 'ok';
      return [init([tool(c)]), toolUse(tool(c), input), toolResult(out), result('{"ok": true}')];
    });
    const { approvalId } = approve(ctx, id, { action: 'jira_comment', target: 'CHECKOUT-1', text: T, inv_version: 1 });
    await settle(ctx);
    expect(calls.map(tool)).toEqual([ATL + 'getJiraIssue', ATL + 'addCommentToJiraIssue', ATL + 'getJiraIssue']);
    expect(JSON.stringify(posted)).toContain('"id":"acc-arun"');
    expect(ctx.store.getApproval(approvalId)!.status).toBe('done');
  });
});

describe('closing moves by transition name from wherever the ticket is', () => {
  const srReady = () => {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'SR' })!;
    ctx.store.transition(id, 'investigating');
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify({ ...GOOD_RESULT, recommended_action: 'reply_and_close_sr' }), inv_version: 1, draft_text: TEXT });
    return { ctx, id };
  };
  const done = jiraIssue(TEXT, 'Done', 'Information Added');
  /** A ticket that walks a workflow: each transition moves it to the status whose offers come next. */
  const workflow = (start: string, offers: Record<string, string[]>, to: Record<string, string>) => {
    let status = start;
    const moves: string[] = [];
    return Object.assign((c: FakeCall) => {
      const input = plannedInput(c);
      let out = 'ok';
      if (tool(c) === ATL + 'getTransitionsForJiraIssue') out = offering(...(offers[status] ?? []));
      if (tool(c) === ATL + 'transitionJiraIssue') { const name = String(input.transition.id).slice(2); moves.push(name); status = to[name]; }
      if (tool(c) === ATL + 'getJiraIssue') out = done;
      return [init([tool(c)]), toolUse(tool(c), input), toolResult(out), result('{"ok": true}')];
    }, { moves });
  };
  const OFFERS = { New: ['TO DO', 'Not an Issue'], 'TO DO': ['In Development', 'On Hold'], 'In Development': ['On Hold', 'Duplicate', 'Complete'], 'Re-Open': ['QA to Dev'], 'QA to Dev': ['In Development'] };
  const TO = { 'TO DO': 'TO DO', 'In Development': 'In Development', Complete: 'Done', 'QA to Dev': 'QA to Dev' };

  it('a ticket already In Development goes straight to Complete (CHECKOUT-30581 failed on a fixed TO DO step)', async () => {
    const { ctx, id } = srReady();
    const w = workflow('In Development', OFFERS, TO);
    fakeClaude(w);
    approve(ctx, id, { action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(w.moves).toEqual(['Complete']);
    expect(ctx.store.getIssue(id)!.state).toBe('done');
  });

  it('a new ticket walks TO DO → In Development → Complete; a Re-Open goes via QA to Dev', async () => {
    for (const [start, path] of [['New', ['TO DO', 'In Development', 'Complete']], ['Re-Open', ['QA to Dev', 'In Development', 'Complete']]] as const) {
      const { ctx, id } = srReady();
      const w = workflow(start, OFFERS, TO);
      fakeClaude(w);
      approve(ctx, id, { action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
      await new Promise((r) => setTimeout(r, 80));
      expect(w.moves).toEqual(path);
      expect(ctx.store.getIssue(id)!.state).toBe('done');
    }
  });

  it('stops (comment stays, partial) when no step on the path is offered, and names what Jira offered', async () => {
    const { ctx, id } = srReady();
    const w = workflow('Blocked', { Blocked: ['Reopen', 'Duplicate'] }, TO);
    fakeClaude(w);
    approve(ctx, id, { action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await settle(ctx);
    expect(w.moves).toEqual([]);
    expect(ctx.store.getIssue(id)!.state).toBe('partial');
    expect(ctx.store.messages('issue', id).at(-1)!.text).toMatch(/✗ Move to Complete — no way to Complete from here — Jira offers: Reopen, Duplicate/);
  });
});

describe('transition names vs the status they lead to', () => {
  it('a path step matches the transition name or its target status ("New-todo" → TO DO, CHECKOUT-30591)', () => {
    const offered = transitionsOf(JSON.stringify({ transitions: [{ id: '551', name: 'New-todo', isAvailable: true, to: { name: 'TO DO' } }] }));
    expect(offered).toEqual([{ id: '551', name: 'New-todo', to: 'TO DO' }]);
    expect(nextHop(['TO DO', 'QA to Dev', 'In Development', 'Complete'], offered, -1)).toBe(0);
    expect(nextHop(['Not an Issue'], offered, -1)).toBe(-1);
    // CHECKOUT-30851, an SR already In Progress: its only way out is named "In progress-done", so the path's last step is the status.
    for (const name of ['Complete', 'In progress-done']) expect(nextHop(['TO DO', 'In Development', 'Done'], [{ id: '1', name, to: 'Done' }], -1)).toBe(2);
  });
});

describe('Finish remaining steps', () => {
  /** A partly done SR: attach/assign/comment went out, the move failed (as on CHECKOUT-30591). */
  const partlyDone = () => {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'SR' })!;
    ctx.store.transition(id, 'investigating');
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify({ ...GOOD_RESULT, recommended_action: 'reply_and_close_sr' }), inv_version: 1, draft_text: TEXT });
    let status = 'New';
    const offers: Record<string, unknown[]> = {
      New: [{ id: '551', name: 'New-todo', to: { name: 'TO DO' } }],
      'TO DO': [{ id: '491', name: 'In Development', to: { name: 'In Development' } }],
      'In Development': [{ id: '501', name: 'Complete', to: { name: 'Done' } }],
    };
    const next: Record<string, string> = { '551': 'TO DO', '491': 'In Development', '501': 'Done' };
    const calls = fakeClaude((c) => {
      const input = plannedInput(c);
      let out = 'ok';
      if (tool(c) === ATL + 'getTransitionsForJiraIssue') out = JSON.stringify({ transitions: offers[status] ?? [] });
      if (tool(c) === ATL + 'transitionJiraIssue') status = next[input.transition.id];
      if (tool(c) === ATL + 'getJiraIssue') out = JSON.stringify({ issues: { nodes: [{ fields: { status: { name: status, statusCategory: { key: status === 'Done' ? 'done' : 'new' } }, resolution: { name: 'Information Added' }, comment: { comments: [{ id: '1', body: TEXT }] } } }] } });
      return [init([tool(c)]), toolUse(tool(c), input), toolResult(out), result('{"ok": true}')];
    });
    return { ctx, id, calls };
  };

  it('first approval stops at the move only if Jira offers nothing on the path; New-todo now walks all the way', async () => {
    const { ctx, id, calls } = partlyDone();
    approve(ctx, id, { action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await new Promise((r) => setTimeout(r, 80));
    expect(calls.filter((c) => tool(c) === ATL + 'transitionJiraIssue').map((c) => plannedInput(c).transition.id)).toEqual(['551', '491', '501']);
    expect(ctx.store.getIssue(id)!.state).toBe('done');
  });

  it('re-runs only the steps that did not succeed, then verifies', async () => {
    const { ctx, id, calls } = partlyDone();
    const a = ctx.store.insertApproval({ issue_id: id, action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, dry_run: 0,
      hash: (await import('../server/executor.ts')).approvalHash({ issue_id: id, action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 }) });
    ctx.store.claimApproval(a.id);
    ctx.store.transition(id, 'approved');
    ctx.store.finishApproval(a.id, 'partial', { steps: [{ what: 'Assign to me', ok: true, detail: '' }, { what: 'Add the comment', ok: true, detail: '' }, { what: 'Move to Complete', ok: false, detail: 'no way' }] });
    ctx.store.transition(id, 'partial');
    await finishApproval(ctx, id);
    await new Promise((r) => setTimeout(r, 80));
    const used = calls.map(tool);
    expect(used).not.toContain(ATL + 'addCommentToJiraIssue');
    expect(used.filter((t) => t === ATL + 'editJiraIssue')).toHaveLength(1); // the resolution only, not the assign
    expect(ctx.store.getApproval(a.id)!.status).toBe('done');
    expect(ctx.store.getIssue(id)!.state).toBe('done');
  });

  it('refuses when the comment never posted or the reply changed', async () => {
    const { ctx, id } = partlyDone();
    const a = ctx.store.insertApproval({ issue_id: id, action: 'jira_comment_close_sr', target: 'CHECKOUT-1', text: TEXT, inv_version: 1, dry_run: 0, hash: 'x' });
    ctx.store.claimApproval(a.id);
    ctx.store.transition(id, 'approved');
    ctx.store.finishApproval(a.id, 'partial', { steps: [{ what: 'Add the comment', ok: false, detail: '' }] });
    ctx.store.transition(id, 'partial');
    await expect(finishApproval(ctx, id)).rejects.toThrow(/comment didn't post/);
    ctx.store.finishApproval(a.id, 'partial', { steps: [{ what: 'Add the comment', ok: true, detail: '' }] });
    await expect(finishApproval(ctx, id)).rejects.toThrow(ApprovalError);
    await expect(finishApproval(ctx, id)).rejects.toThrow(/changed since you approved/);
  });

  describe('Slack replies (One8 incident: issue 3 was "done" with only a draft)', () => {
    const SLACK = 'mcp__claude_ai_Slack__';
    const POSTED = '1795969431.271699';
    function slackReady() {
      const ctx = tmpCtx();
      ctx.config.executor.live = true;
      const id = ctx.store.insertIssue({ source: 'fire', external_id: '1795966416.524729', title: 'One8 checkout failing' })!;
      ctx.store.transition(id, 'investigating');
      const r = { ...GOOD_RESULT, draft: { ...GOOD_RESULT.draft, channel: 'slack', target: 'thread' } };
      ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(r), inv_version: 1, draft_text: TEXT });
      return { ctx, id, body: { action: 'slack_reply', target: 'C023MU6TD50:1795966416.524729', text: TEXT, inv_version: 1 } };
    }
    const slackFake = (thread: () => string) => (c: FakeCall) => [
      init([tool(c)]), toolUse(tool(c), plannedInput(c)),
      toolResult(tool(c) === SLACK + 'slack_send_message'
        ? JSON.stringify({ message_link: 'x', message_context: { message_ts: POSTED, channel_id: 'C023MU6TD50' } })
        : thread()),
      result('{"ok": true}'),
    ];

    it('posts in the thread, reads the thread back, and only then is done', async () => {
      const { ctx, id, body } = slackReady();
      const calls = fakeClaude(slackFake(() => JSON.stringify({ messages: [{ ts: POSTED, text: TEXT }] })));
      const { approvalId } = approve(ctx, id, body);
      await settle(ctx);
      expect(calls.map(tool)).toEqual([SLACK + 'slack_send_message', SLACK + 'slack_read_thread']);
      expect(plannedInput(calls[0])).toEqual({ channel_id: 'C023MU6TD50', thread_ts: '1795966416.524729', message: TEXT });
      expect(ctx.store.getApproval(approvalId)!.status).toBe('done');
      expect(ctx.store.getIssue(id)!.state).toBe('done');
    });

    it('a post that does not read back is never done; Retry check reads again without posting twice', async () => {
      const { ctx, id, body } = slackReady();
      let thread = JSON.stringify({ messages: [{ ts: '1795966416.524729', text: 'Can we check this asap?' }] });
      const calls = fakeClaude(slackFake(() => thread));
      approve(ctx, id, body);
      await settle(ctx);
      expect(ctx.store.getIssue(id)!.state).toBe('partial');
      thread = JSON.stringify({ messages: [{ ts: POSTED, text: TEXT }] });
      await finishApproval(ctx, id);
      expect(ctx.store.getIssue(id)!.state).toBe('done');
      expect(calls.filter((c) => tool(c) === SLACK + 'slack_send_message')).toHaveLength(1);
      // Retry check reads by the posted ts the console stored (not only by text).
      expect(JSON.parse(ctx.store.approvals(id).at(-1)!.result!).posted_ts).toBe(POSTED);
    });

    it('parses the posted ts and finds the message by ts or by text', () => {
      expect(slackPostedTs(JSON.stringify({ message_context: { message_ts: POSTED } }))).toBe(POSTED);
      expect(parseSlackReadBack(`... ${POSTED} ...`, 'anything', POSTED).commentFound).toBe(true);
      expect(parseSlackReadBack('reply: *one8* sold   out after payment, so Shopify refused', 'one8 sold out after payment, so Shopify refused', null).commentFound).toBe(true);
      expect(parseSlackReadBack('someone else said hi', TEXT, POSTED).commentFound).toBe(false);
      // OffDuty thread, 29 Nov: Slack returned the tag as <@U…|Sana> and the console missed its own posted reply.
      const sent = '<@U0TESTUSR02> Our side cart and GoKwik checkout can only show discounts that are set up on the GoKwik dashboard.';
      const thread = '> Rajath Shetty:\\n> > <@U0TESTUSR02|Sana> Our side cart and GoKwik checkout can only show discounts that are set up on the GoKwik dashboard. This code wasn\'t, so';
      expect(parseSlackReadBack(thread, sent, null).commentFound).toBe(true);
      expect(parseSlackReadBack('see <https://x.io/a|the doc> now', 'see <https://x.io/a> now please', null).commentFound).toBe(false);
    });
  });

  it('executor step runs cannot reach the KwikScout plugin tools (issue 11: read-back refused)', () => {
    expect(executorFlags('mcp__claude_ai_Atlassian__getJiraIssue').disallowed).toContain('mcp__plugin_kwikscout_kwik-atlassian');
  });

  it("save_query's step keeps its own server: kwik-db run_query is reachable, the other KwikScout servers are not (#101 #102)", () => {
    const d = executorFlags('mcp__plugin_kwikscout_kwik-db__run_query').disallowed;
    expect(d).not.toContain('mcp__plugin_kwikscout_kwik-db');
    expect(d).toContain('mcp__plugin_kwikscout_kwik-atlassian');
  });
});

/** Resolves once `cond` holds (polls), so tests don't depend on fixed sleeps under load. */
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('a non-closing card can assign and move the ticket (#53, #61, #73)', () => {
  const after = { assign_to: 'Arun Tandon', move_to: ['TO DO', 'In Progress', 'Code Review'] };
  function ready(r: Record<string, unknown>) {
    const ctx = tmpCtx();
    ctx.config.executor.live = true;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 't' })!;
    ctx.store.transition(id, 'investigating');
    ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify({ ...GOOD_RESULT, ...r }), inv_version: 1, draft_text: TEXT });
    return { ctx, id };
  }
  const ticket = (status: string, assignee: string | null) => JSON.stringify({ issues: { nodes: [{ key: 'CHECKOUT-1', fields: {
    status: { name: status }, resolution: null, reporter: { accountId: 'acc-arun', displayName: 'Arun Tandon' },
    assignee: assignee ? { accountId: assignee, displayName: 'Arun Tandon' } : null, comment: { comments: [{ id: '1', body: adf(TEXT) }] },
  } }] } });

  it('the contract keeps jira_after only on a Jira reply that does not close', async () => {
    const { parseInvestigation } = await import('../server/contract.ts');
    const p = (r: Record<string, unknown>) => parseInvestigation('```json\n' + JSON.stringify({ ...GOOD_RESULT, ...r }) + '\n```');
    const a = p({ recommended_action: 'redirect', jira_after: { assign_to: '[~Arun Tandon]', move_to: 'Code Review' } });
    expect(a.ok && a.value.jira_after).toEqual({ assign_to: 'Arun Tandon', move_to: ['Code Review'] });
    const b = p({ recommended_action: 'close_alert', jira_after: after });
    expect(b.ok && b.value.jira_after).toBeUndefined();
  });

  it('the card says what approving does: comment only, or comment then assign and move', async () => {
    const { plannedAction } = await import('../server/executor.ts');
    const issue = { source: 'jira', external_id: 'CHECKOUT-1' } as never;
    expect(plannedAction(issue, { ...GOOD_RESULT, recommended_action: 'redirect' } as never)!.note).toMatch(/only — the ticket stays on this board/);
    expect(plannedAction(issue, { ...GOOD_RESULT, recommended_action: 'reply_thread' } as never)!.note).toMatch(/only — assignee and status stay/);
    const p = plannedAction(issue, { ...GOOD_RESULT, recommended_action: 'redirect', jira_after: after } as never)!;
    expect(p.note).toBe('Comment on CHECKOUT-1, then assign to Arun Tandon and move to Code Review');
    expect(p.after).toEqual(after);
  });

  it('live: comment, assign to the looked-up person, walk the statuses, then read back assignee and status', async () => {
    const { ctx, id } = ready({ recommended_action: 'redirect', jira_after: after });
    let at = 'New';
    const calls = fakeClaude((c) => {
      const input = plannedInput(c);
      if (tool(c) === ATL + 'transitionJiraIssue') at = String(input.transition.id).replace('t-', '');
      const next: Record<string, string[]> = { New: ['TO DO'], 'TO DO': ['In Progress'], 'In Progress': ['Code Review'] };
      const out = tool(c) === ATL + 'getJiraIssue' ? ticket(at, at === 'New' ? null : 'acc-arun')
        : tool(c) === ATL + 'getTransitionsForJiraIssue' ? offering(...(next[at] ?? [])) : 'ok';
      return [init([tool(c)]), toolUse(tool(c), input), toolResult(out), result('{"ok": true}')];
    });
    const { approvalId } = approve(ctx, id, { action: 'jira_comment', target: 'CHECKOUT-1', text: TEXT, inv_version: 1 });
    await until(() => !['pending', 'executing'].includes(ctx.store.getApproval(approvalId)!.status));
    const assign = calls.find((c) => tool(c) === ATL + 'editJiraIssue');
    expect(plannedInput(assign!).fields).toEqual({ assignee: { accountId: 'acc-arun' } });
    expect(at).toBe('Code Review');
    expect(ctx.store.getApproval(approvalId)!.status).toBe('done');
  });

  it('read-back fails when the ticket is not assigned or not moved as approved', () => {
    const v = { commentFound: true, status: 'Code Review', resolution: null, assignee: { id: 'acc-arun', name: 'Arun Tandon' } };
    const want = { ...after, assigneeId: 'acc-arun' };
    expect(verificationPasses('jira_comment', v, want)).toBe(true);
    expect(verificationPasses('jira_comment', { ...v, status: 'New' }, want)).toBe(false);
    expect(verificationPasses('jira_comment', { ...v, assignee: { id: 'acc-other', name: 'x' } }, want)).toBe(false);
    expect(parseJiraReadBack(ticket('Code Review', 'acc-arun'), TEXT, [], true).assignee).toEqual({ id: 'acc-arun', name: 'Arun Tandon' });
  });
});
