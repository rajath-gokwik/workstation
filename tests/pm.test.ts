import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { passAlive, Pm } from '../server/pm.ts';
import { classify, isPmSession } from '../scripts/session-hook.mjs';

const mk = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-'));
  return { pm: new Pm(new DatabaseSync(':memory:'), dir, 4310, '/repo'), dir };
};

describe('PM agent', () => {
  it('starts one pass at a time and marks its session for the hook', async () => {
    const { pm, dir } = mk();
    let n = 0;
    pm.startSession = async () => 40 + ++n;
    pm.alive = () => true;
    expect(await pm.start()).toBe(41);
    expect(await pm.start()).toBe(41);
    expect(isPmSession(dir, 41)).toBe(true);
    expect(isPmSession(dir, 42)).toBe(false);
  });
  it('a stopped pass that never finished no longer blocks the next one', () => {
    expect(passAlive({ done: 0, want_running: 1 })).toBe(true);
    expect(passAlive({ done: 0, want_running: 0 })).toBe(false);
    expect(passAlive({ done: 1, want_running: 1 })).toBe(false);
    expect(passAlive(null)).toBe(false);
  });
  it('proposals rank by impact; accept types into the Maintainer, reject only records', async () => {
    const { pm } = mk();
    const sent: string[] = [];
    pm.sendToMaintainer = async (l) => { sent.push(l); };
    pm.propose(41, { title: 'Low', detail: 'd', evidence: 'e', impact: 1 });
    pm.propose(41, { title: 'High', detail: 'Do the thing', evidence: 'saw it', impact: 5 });
    expect(pm.list().map((p) => p.title)).toEqual(['High', 'Low']);
    const [high, low] = pm.list();
    await pm.decide(high.id, true);
    await pm.decide(low.id, false);
    expect(sent).toEqual([`PM proposal #${high.id} accepted: High. Do the thing Evidence: saw it — build it (test, build, restart), commit, and say what changed.`]);
    expect(pm.list().map((p) => p.status)).toEqual(['accepted', 'rejected']);
    await expect(pm.decide(high.id, false)).rejects.toThrow(/already accepted/);
  });
  it('a proposal that needs no decision goes straight to the Maintainer; one that does waits for the user', async () => {
    const { pm } = mk();
    const sent: string[] = [];
    pm.sendToMaintainer = async (l) => { sent.push(l); };
    expect(pm.propose(41, { title: 'Bug', detail: 'Fix it', evidence: 'e', impact: 3, needs_decision: false })).toMatch(/went to the Maintainer/);
    expect(pm.propose(41, { title: 'Call', detail: 'Which way?', evidence: 'e', impact: 3, needs_decision: true })).toMatch(/for the user to decide/);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/accepted: Bug/);
    expect(Object.fromEntries(pm.list().map((p) => [p.title, p.status]))).toEqual({ Bug: 'accepted', Call: 'open' });
  });
  it('a pass files at most 8 proposals; the 9th is refused (two passes filed 14 on 10 Dec)', () => {
    const { pm } = mk();
    for (let i = 1; i <= 8; i++) pm.propose(50, { title: `t${i}`, detail: 'd', evidence: 'e', impact: 3 });
    expect(() => pm.propose(50, { title: 't9', detail: 'd', evidence: 'e', impact: 3 })).toThrow(/already filed 8 proposals/);
    expect(() => pm.propose(51, { title: 'other pass', detail: 'd', evidence: 'e', impact: 3 })).not.toThrow();
  });
  it('counts page views for the signals', () => {
    const { pm } = mk();
    pm.recordView('home'); pm.recordView('home'); pm.recordView('nope');
    expect((pm.signals() as { page_views_14d: unknown[] }).page_views_14d).toEqual([{ view: 'home', opens: 2 }]);
  });
  it('the hook denies a PM session what would ask, and writes to the console API', () => {
    expect(classify('Bash', { command: 'gh pr comment 1 --body x' }, '', true).decision).toBe('deny');
    expect(classify('mcp__claude_ai_Slack__slack_send_message', {}, '', true).decision).toBe('deny');
    expect(classify('Bash', { command: 'curl -X POST http://127.0.0.1:4310/api/issues/3/approve' }, '', true).decision).toBe('deny');
    expect(classify('Bash', { command: 'curl -s http://127.0.0.1:4310/api/home' }, '', true).decision).toBe('allow');
    expect(classify('Bash', { command: 'gh pr comment 1 --body x' }, '', false).decision).toBe('ask');
  });
});
