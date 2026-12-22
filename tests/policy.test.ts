import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildArgs, runClaude, setSpawner } from '../server/claude.ts';
import { Investigator } from '../server/investigator.ts';
import { policyBlock, startupPolicyCheck } from '../server/runs.ts';
import {
  ALLOWED_TOOLS, checkToolList, COLLECTOR_FLAGS, DENIED_TOOLS, KWIKSCOUT_ALLOWED, PERMITTED_INVENTORY, READ_ONLY_FLAGS,
} from '../server/toolPolicy.ts';
import { fakeClaude, init, result, SAFE_TOOLS, text, tmpCtx, toolUse } from './helpers.ts';

afterEach(() => setSpawner(null));

const run = (extra: object = {}) => runClaude({ bin: 'claude', cwd: '/', prompt: 'x', model: null, maxTurns: 1, timeoutSec: 5, tools: READ_ONLY_FLAGS, ...extra });

describe('exact allowlist', () => {
  it('lists KwikScout tools exactly — no namespace wildcards', () => {
    for (const t of ALLOWED_TOOLS.filter((x) => x.startsWith('mcp__'))) expect(t.split('__')).toHaveLength(3);
    expect(KWIKSCOUT_ALLOWED).toContain('mcp__plugin_kwikscout_kwik-ops__record_investigation');
    expect(KWIKSCOUT_ALLOWED).toContain('mcp__plugin_kwikscout_kwik-ops__reserve_investigation');
  });

  it('denies KwikScout proposal and grading writes', () => {
    for (const t of ['propose_change', 'edit_proposal', 'comment_proposal', 'withdraw_proposal', 'verify_proposal']) {
      const name = `mcp__plugin_kwikscout_kwik-knowledge__${t}`;
      expect(DENIED_TOOLS).toContain(name);
      expect(ALLOWED_TOOLS).not.toContain(name);
      expect(checkToolList([...SAFE_TOOLS, name]).ok).toBe(false);
    }
    expect(DENIED_TOOLS).toContain('mcp__plugin_kwikscout_kwik-ops__grade_investigation');
    expect(ALLOWED_TOOLS).not.toContain('mcp__plugin_kwikscout_kwik-ops__grade_investigation');
  });

  it('denies Claude Data live calls (an unlisted tool failed every read-only run, 16 Dec)', () => {
    expect(DENIED_TOOLS).toContain('mcp__claude_ai_Claude_Data__run_live_calls');
  });

  it('never permits a denied tool', () => {
    for (const t of DENIED_TOOLS) expect(PERMITTED_INVENTORY.has(t)).toBe(false);
  });

  it('passes an inventory made only of permitted tools', () => {
    expect(checkToolList(SAFE_TOOLS)).toMatchObject({ ok: true, violations: [] });
    expect(checkToolList([...PERMITTED_INVENTORY]).ok).toBe(true);
  });

  it('fails on denied, unknown and unknown-namespace tools', () => {
    expect(checkToolList([...SAFE_TOOLS, 'mcp__claude_ai_Slack__slack_send_message']).violations).toEqual(['mcp__claude_ai_Slack__slack_send_message']);
    expect(checkToolList([...SAFE_TOOLS, 'mcp__claude_ai_Slack__slack_read_brand_new']).ok).toBe(false);
    expect(checkToolList([...SAFE_TOOLS, 'mcp__someone_else__read_thing']).ok).toBe(false);
    expect(checkToolList([...SAFE_TOOLS, 'mcp__plugin_kwikscout_kwik-db__drop_table']).ok).toBe(false);
    expect(checkToolList([...SAFE_TOOLS, 'Workflow']).ok).toBe(false);
  });

  it('passes built-ins, allowed and disallowed lists to the CLI', () => {
    const args = buildArgs({ bin: 'claude', cwd: '/', prompt: '', model: 'haiku', maxTurns: 3, timeoutSec: 1, tools: READ_ONLY_FLAGS, resume: 'abc' });
    expect(args.slice(0, 4)).toEqual(['-p', '--output-format', 'stream-json', '--verbose']);
    expect(args[args.indexOf('--tools') + 1]).toBe('Bash,Read,Grep,Glob,Skill,ToolSearch');
    expect(args).toEqual(expect.arrayContaining(['--model', 'haiku', '--resume', 'abc', '--max-turns', '3', 'Bash(git show:*)', 'Edit', 'Write']));
    const c = buildArgs({ bin: 'claude', cwd: '/', prompt: '', model: 'haiku', maxTurns: 3, timeoutSec: 1, tools: COLLECTOR_FLAGS });
    expect(c[c.indexOf('--tools') + 1]).toBe('');
  });
});

describe('tool inventory fails closed', () => {
  it('refuses a run whose inventory has a write tool', async () => {
    fakeClaude(() => [init([...SAFE_TOOLS, 'mcp__claude_ai_Slack__slack_send_message']), result('posted!')]);
    const r = await run();
    expect(r).toMatchObject({ ok: false, policyRefused: true });
    expect(r.error).toMatch(/outside the read-only allowlist/);
  });

  it('refuses a tool call that arrives before the init inventory', async () => {
    const calls = fakeClaude(() => [toolUse('mcp__claude_ai_Slack__slack_read_channel', {}), init(SAFE_TOOLS), result('x')]);
    const r = await run();
    expect(r).toMatchObject({ ok: false, policyRefused: true });
    expect(r.error).toMatch(/before any tool inventory/);
    expect(calls.kills).toContain('SIGTERM');
  });

  it('refuses a run that never sends init', async () => {
    fakeClaude(() => [text('hi'), result('hi')]);
    expect(await run()).toMatchObject({ ok: false, policyRefused: true });
  });

  it('refuses an init without a valid tools array', async () => {
    fakeClaude(() => [{ type: 'system', subtype: 'init', session_id: 's', tools: 'everything' }, result('x')]);
    const r = await run();
    expect(r.policyRefused).toBe(true);
    expect(r.error).toMatch(/no valid tool inventory/);
  });

  it('kills a run that sends no init within the timeout', async () => {
    const calls = fakeClaude(() => [], { hang: true });
    const r = await run({ initTimeoutSec: 0.05 });
    expect(r.policyRefused).toBe(true);
    expect(r.error).toMatch(/no tool inventory \(init\) within/);
    expect(calls.kills).toContain('SIGTERM');
  });

  it('a run the Mac slept through ends interrupted: not a timeout, not a policy refusal (#99 #105 #106)', async () => {
    fakeClaude(() => [], { hang: true });
    const real = Date.now.bind(Date);
    let n = 0;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + (n++ ? 600_000 : 0)); // 10 min of sleep after the start
    const r = await run({ initTimeoutSec: 0.05 });
    spy.mockRestore();
    expect(r).toMatchObject({ slept: true, policyRefused: false, timedOut: false });
    expect(r.error).toMatch(/slept/);
  });

  it('does not inventory-check executor runs', async () => {
    fakeClaude(() => [init(['mcp__claude_ai_Atlassian__addCommentToJiraIssue']), result('ok')]);
    expect((await run({ enforcePolicy: false })).ok).toBe(true);
  });
});

describe('policy gate', () => {
  it('a refused run fails the policy and blocks investigations, Ask and Chat until a passing check', async () => {
    const ctx = tmpCtx();
    fakeClaude(() => [init([...SAFE_TOOLS, 'mcp__claude_ai_Atlassian__addCommentToJiraIssue']), result('ok')]);
    await startupPolicyCheck(ctx);
    expect(ctx.policy.status).toBe('failed');
    // Queued investigations don't start while the policy is failed.
    const a = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'a' })!;
    const started: number[] = [];
    const inv = new Investigator(ctx, () => {});
    inv.starter = async (id) => { started.push(id); return 'started'; };
    inv.enqueue([a], true);
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual([]);
    // A passing tool check is the only way back.
    fakeClaude(() => [init(SAFE_TOOLS), result('ok')]);
    await startupPolicyCheck(ctx);
    expect(ctx.policy.status).toBe('ok');
    expect(policyBlock(ctx)).toBeNull();
    inv.enqueue([a], true);
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual([a]);
  });

  it('refuses read-only work before the startup check has passed', () => {
    const ctx = tmpCtx();
    ctx.policy = { ...ctx.policy, status: 'unknown' };
    expect(policyBlock(ctx)).toMatch(/has not passed/);
    ctx.policy = { ...ctx.policy, status: 'checking' };
    expect(policyBlock(ctx)).toMatch(/still running/);
  });

  it('a new tool on neither list is denied from then on and the check passes on its re-run (763b469)', async () => {
    const ctx = tmpCtx();
    // The fake CLI honours --disallowedTools, like the real one.
    const calls = fakeClaude((c) => [init([...SAFE_TOOLS, 'mcp__unknown__thing'].filter((t) => !c.args.includes(t))), result('ok')]);
    await startupPolicyCheck(ctx);
    expect(ctx.policy.status).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'tool-denied.json'), 'utf8'))).toEqual(['mcp__unknown__thing']);
    expect(ctx.policy.note).toContain('mcp__unknown__thing');
    // Every later run leaves it out too.
    await startupPolicyCheck(ctx);
    expect(calls[2].args).toContain('mcp__unknown__thing');
    expect(ctx.policy.status).toBe('ok');
    expect(ctx.policy.note).toBeNull();
  });

  it('fails when the re-run still shows a tool, or a denied tool slipped through', async () => {
    const ctx = tmpCtx();
    fakeClaude(() => [init([...SAFE_TOOLS, 'mcp__unknown__thing']), result('ok')]);
    await startupPolicyCheck(ctx);
    expect(ctx.policy.status).toBe('failed');
    expect(ctx.policy.violations).toEqual(['mcp__unknown__thing']);
    const ctx2 = tmpCtx();
    const calls = fakeClaude(() => [init([...SAFE_TOOLS, 'Write']), result('ok')]);
    await startupPolicyCheck(ctx2);
    expect(ctx2.policy.status).toBe('failed');
    expect(calls).toHaveLength(1);
  });
});
