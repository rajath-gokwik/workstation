import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DEFAULT_CONFIG, type Config } from '../server/config.ts';
import { setSpawner, type ChildLike } from '../server/claude.ts';
import type { Ctx } from '../server/runs.ts';
import { Store } from '../server/store.ts';

export function tmpCtx(over: Partial<Config> = {}): Ctx {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oncall-test-'));
  const config = { ...structuredClone(DEFAULT_CONFIG), claudeBin: '/nonexistent/claude', skillDir: '/nonexistent/skill', devSkillDir: '/nonexistent/dev-skill', ...over };
  return {
    store: new Store(path.join(dir, 'test.db')), config, dataDir: dir, agentCwd: dir,
    policy: { status: 'ok', reason: null, violations: [], toolCount: 0, checkedAt: null }, instanceId: 'test-instance', log: () => {},
  };
}

export interface FakeCall { args: string[]; prompt: string; env?: Record<string, string> }

/**
 * Replaces the claude process: each call gets the next scripted list of stream-json events.
 * With `hang`, the process stays alive after its events until it is killed.
 */
export function fakeClaude(script: (call: FakeCall, n: number) => object[], opts: { hang?: boolean } = {}): FakeCall[] & { kills: string[] } {
  const calls = Object.assign([] as FakeCall[], { kills: [] as string[] });
  setSpawner((_bin, args, spawnOpts) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const child = new EventEmitter() as EventEmitter & ChildLike;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      stdout.end();
      stderr.end();
      setImmediate(() => child.emit('close', 0, null));
    };
    Object.assign(child, { stdin, stdout, stderr, kill: (sig: string) => { calls.kills.push(sig); close(); return true; } });
    let prompt = '';
    stdin.on('data', (d) => { prompt += d.toString(); });
    stdin.on('end', () => {
      const call = { args, prompt, ...(spawnOpts?.env ? { env: spawnOpts.env } : {}) };
      calls.push(call);
      for (const e of script(call, calls.length - 1)) if (!closed) stdout.write(JSON.stringify(e) + '\n');
      if (!opts.hang) close();
    });
    return child;
  });
  return calls;
}

export const toolUse = (name: string, input: unknown, id = 'tu1') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
export const toolResult = (content: unknown, id = 'tu1', isError = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] } });
/** The value after a flag in a fake call's argv. */
export const argAfter = (c: FakeCall, flag: string) => c.args[c.args.indexOf(flag) + 1];

export const init = (tools: string[], session = 'sess-1') => ({ type: 'system', subtype: 'init', session_id: session, tools });
export const text = (t: string, session = 'sess-1') => ({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: t }] } });
export const result = (t: string, session = 'sess-1', cost = 0.01) => ({ type: 'result', subtype: 'success', is_error: false, result: t, session_id: session, total_cost_usd: cost, num_turns: 3 });
export const SAFE_TOOLS = ['Read', 'Grep', 'Glob', 'Bash', 'Skill', 'ToolSearch', 'mcp__claude_ai_Slack__slack_read_channel', 'mcp__claude_ai_Atlassian__getJiraIssue', 'mcp__plugin_kwikscout_kwik-db__run_query'];

export const GOOD_RESULT = {
  summary: 'one8 sold out in a flash sale; refunds went through.', cause: 'Out of stock', impact: '58 refunds',
  evidence: [{ src: 'SigNoz', text: '58 out-of-stock refunds' }], signal_recovered: true, verdict: 'not_an_issue',
  recommended_action: 'close_alert', draft: { channel: 'jira', target: 'CHECKOUT-1', text: 'one8 ran out of stock.' },
  trace: [{ step: 'Read the rule', took: '4s' }],
};

/** Waits until the executor is idle in ctx (no pending/executing approval, no running run), so a busy machine doesn't fail timing-based tests. */
export async function settle(ctx: Ctx): Promise<void> {
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const busy = () => (ctx.store.db.prepare("SELECT (SELECT COUNT(*) FROM approvals WHERE status IN ('pending','executing')) + (SELECT COUNT(*) FROM runs WHERE status = 'running') AS n").get() as { n: number }).n > 0;
  await tick();
  for (let i = 0; i < 250 && busy(); i++) await tick();
  await tick();
}
