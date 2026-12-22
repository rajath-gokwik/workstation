import { IGNORED, RESEND_GUARD_MS } from '../server/wrapup.ts';
import { describe, expect, it, vi } from 'vitest';
import { createEngine } from '../server/engine.ts';
import { wrapupLine } from '../web/src/display.ts';
import { GOOD_RESULT, tmpCtx } from './helpers.ts';

const tick = () => new Promise((r) => setTimeout(r, 10));

function readyIssue() {
  const ctx = tmpCtx();
  const engine = createEngine(ctx);
  const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-9', title: 't' })!;
  ctx.store.transition(id, 'investigating');
  ctx.store.transition(id, 'ready', null, { result_json: JSON.stringify(GOOD_RESULT), inv_version: 1, draft_text: 'x' });
  return { ctx, engine, id };
}

describe('wrap-up runs inside the issue session', () => {
  it('an issue you ignored (#91) leaves the queue and gets no wrap-up; one closed otherwise still does', async () => {
    const { ctx, engine, id } = readyIssue();
    const sent: number[] = [];
    engine.wrapup.inSession = async (i) => { sent.push(i); return true; };
    engine.investigator.enqueue([id], false);
    engine.investigator.drop(id);
    expect(engine.investigator.isPending(id)).toBe(false);
    ctx.store.transition(id, 'not_ours', IGNORED);
    await tick();
    expect(sent).toEqual([]);
    ctx.store.transition(id, 'new', 'Put back by you');
    ctx.store.transition(id, 'not_ours', 'Not ours: payments team');
    await tick();
    expect(sent).toEqual([id]);
  });

  it('done → the wrap-up prompt goes to the session, once per reply version', async () => {
    const { ctx, engine, id } = readyIssue();
    const sent: number[] = [];
    engine.wrapup.inSession = async (i) => { sent.push(i); return true; };
    ctx.store.transition(id, 'done', 'Closed in Jira');
    await tick();
    expect(sent).toEqual([id]);
    expect(ctx.store.getIssue(id)!.wrapup_status).toBe('in_session');
    await engine.wrapup.request(id, false);
    expect(sent).toEqual([id]);
    // Retry right away: not typed again, and the button is told why
    expect(await engine.wrapup.request(id, true)).toEqual({ sent: false, message: expect.stringMatching(/^Already sent to the issue's session \d+ s ago/) });
    expect(sent).toEqual([id]);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + RESEND_GUARD_MS + 1000);
    try { expect(await engine.wrapup.request(id, true)).toEqual({ sent: true, message: "Sent to the issue's session." }); } finally { spy.mockRestore(); }
    expect(sent).toEqual([id, id]);
  });

  it('not ours also wraps up (grade + routing lesson), once', async () => {
    const { ctx, engine, id } = readyIssue();
    const sent: number[] = [];
    engine.wrapup.inSession = async (i) => { sent.push(i); return true; };
    ctx.store.transition(id, 'not_ours', 'Moved to PM-8420');
    await tick();
    expect(sent).toEqual([id]);
    expect(ctx.store.getIssue(id)!.wrapup_status).toBe('in_session');
  });

  it('an issue without a session is skipped, with the reason', async () => {
    const { ctx, engine, id } = readyIssue();
    engine.wrapup.inSession = async () => false;
    ctx.store.transition(id, 'done', 'Closed in Jira');
    await tick();
    expect(ctx.store.getIssue(id)).toMatchObject({ wrapup_status: 'skipped', wrapup_error: 'no session to wrap up' });
  });

  it('shows each state in the UI', () => {
    expect(wrapupLine('in_session', null)!.text).toMatch(/sent to the session/);
    expect(wrapupLine('skipped', 'no session to wrap up')!.text).toBe('No wrap-up — no session to wrap up');
    expect(wrapupLine('failed', 'boom\nmore')!.text).toBe('Wrap-up failed — boom');
    expect(wrapupLine(null, null)).toBeNull();
    expect(wrapupLine('in_session', null, 'nector-issue-checking')!.text).toBe('Wrap-up sent to nector-issue-checking, the session that took it over (grade + skill update) — see that session');
  });

});

describe('a ticket that left the oncall filter is not called closed (#47 #63 #77 #45 #65)', () => {
  it('the wrap-up has the session read the ticket and record closed / moved / other status first', async () => {
    const { issueWrapupPrompt, LEFT_FILTER_CHECK } = await import('../server/sessions/prompts.ts');
    const { CLOSED_IN_JIRA } = await import('../server/watcher.ts');
    expect(CLOSED_IN_JIRA).not.toMatch(/^Closed/);
    const issue = { id: 1, source: 'jira', external_id: 'CHECKOUT-9', title: 't' } as never;
    const p = issueWrapupPrompt(issue, CLOSED_IN_JIRA);
    expect(p.startsWith(LEFT_FILTER_CHECK)).toBe(true);
    expect(p).toMatch(/requested_key/);
    expect(p).toMatch(/Wrap up: CHECKOUT-9 is done — it left the open oncall filter/);
    expect(issueWrapupPrompt(issue, 'Posted and verified')).not.toMatch(/requested_key/);
  });
});

describe('corrections about how Rajath wants things go to the personal layer, not a task skill (6 Dec)', () => {
  it('every wrap-up and the standing instructions route them to ~/.claude/CLAUDE.md', async () => {
    const p = await import('../server/sessions/prompts.ts');
    const jira = { id: 1, source: 'jira', external_id: 'CHECKOUT-9', title: 't' } as never;
    const gh = { id: 2, source: 'github', external_id: 'GoKwik/x#1', title: 't' } as never;
    const lines = [
      p.issueWrapupPrompt(jira, 'Posted and verified'),
      p.issueWrapupPrompt(gh, 'closed'),
      p.handlerWrapupPrompt([{ id: 1, source: 'jira', external_id: 'CHECKOUT-9' }], 'closed'),
      p.handlerWrapupPrompt([{ id: 2, source: 'github', external_id: 'GoKwik/x#1' }], 'closed'),
      p.sessionInstructions({ jira_key: null, note: null }, '/tmp/x', '/tmp/dev-skill'),
    ];
    for (const l of lines) expect(l).toContain(p.PERSONAL_LAYER);
    expect(p.PERSONAL_LAYER).toBe('~/.claude/CLAUDE.md');
  });
});
