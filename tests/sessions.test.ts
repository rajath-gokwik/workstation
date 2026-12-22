import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { msg } from '../server/messages.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { opened } from './setup.ts';
import { classify, GATE_MATCHER, grantFollowUps, isDeployComment, isFollowUp, spendDeployGrant } from '../scripts/session-hook.mjs';
import { findTranscript, projectDirName, readTranscript, setProjectsRoot, TranscriptState } from '../server/sessions/transcript.ts';
import { Terminals, terminalsConfig } from '../server/terminals/service.ts';
import { newSessionArgs, setTmuxExec, type ExecResult } from '../server/terminals/tmux.ts';
import { GOOD_RESULT, tmpCtx } from './helpers.ts';
import { createHandler, dataTool, DATA_TOOLS, refreshTools, toolsFor } from '../server/sessions/mcp.ts';

const HOME = os.homedir();
const c = (cmd: string, cwd = '/Users/me/repo') => classify('Bash', { command: cmd }, cwd).decision;

describe('Test click: one /deploy comment without asking', () => {
  it('only a bare /deploy comment, only once, only before it expires', () => {
    expect(isDeployComment('gh pr comment 12 -R GoKwik/x --body "/deploy red"')).toBe(true);
    expect(isDeployComment("gh pr comment 12 --body '/deploy blue'")).toBe(true);
    expect(isDeployComment('gh pr comment 12 --body "/deploy red please"')).toBe(false);
    expect(isDeployComment('gh pr comment 12 --body "/deploy red" && gh pr merge 12')).toBe(false);
    expect(isDeployComment('gh pr comment 12 --body "lgtm"')).toBe(false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-grant-'));
    fs.mkdirSync(path.join(dir, 'sessions', 'grants'), { recursive: true });
    const grant = (until: number) => fs.writeFileSync(path.join(dir, 'sessions', 'grants', '5-deploy'), String(until));
    const cmd = 'gh pr comment 12 --body "/deploy red"';
    grant(2000);
    expect(spendDeployGrant(dir, 6, cmd, 1000)).toBe(false); // another session's grant
    expect(spendDeployGrant(dir, 5, 'gh pr comment 12 --body "hi"', 1000)).toBe(false);
    expect(spendDeployGrant(dir, 5, cmd, 1000)).toBe(true);
    expect(spendDeployGrant(dir, 5, cmd, 1000)).toBe(false); // spent
    grant(500);
    expect(spendDeployGrant(dir, 5, cmd, 1000)).toBe(false); // expired
    // Another team's deploy command comes with the grant.
    fs.writeFileSync(path.join(dir, 'sessions', 'grants', '5-deploy'), '2000\n/ship');
    expect(spendDeployGrant(dir, 5, cmd, 1000)).toBe(false);
    expect(spendDeployGrant(dir, 5, 'gh pr comment 12 --body "/ship green"', 1000)).toBe(true);
  });
});

describe('session hook: follow-ups of an approved write (#131)', () => {
  it('uploads to the same conversation and transitions/edits of the same ticket run for 10 minutes; new messages still ask', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-follow-'));
    const S = 'mcp__claude_ai_Slack__', A = 'mcp__claude_ai_Atlassian__';
    grantFollowUps(dir, 5, S + 'slack_send_message', { channel_id: 'D1', message: 'hi' }, 0);
    grantFollowUps(dir, 5, A + 'addCommentToJiraIssue', { issueIdOrKey: 'checkout-9', commentBody: 'x' }, 0);
    expect(isFollowUp(dir, 5, S + 'slack_complete_file_upload', { channel_id: 'D1' }, 1000)).toBe(true);
    expect(isFollowUp(dir, 5, S + 'slack_complete_file_upload', { channel_id: 'D2' }, 1000)).toBe(false); // another conversation
    expect(isFollowUp(dir, 6, S + 'slack_complete_file_upload', { channel_id: 'D1' }, 1000)).toBe(false); // another session
    expect(isFollowUp(dir, 5, S + 'slack_send_message', { channel_id: 'D1' }, 1000)).toBe(false); // a new message asks
    expect(isFollowUp(dir, 5, A + 'transitionJiraIssue', { issueIdOrKey: 'CHECKOUT-9' }, 1000)).toBe(true);
    expect(isFollowUp(dir, 5, A + 'addCommentToJiraIssue', { issueIdOrKey: 'CHECKOUT-9' }, 1000)).toBe(false);
    expect(isFollowUp(dir, 5, A + 'transitionJiraIssue', { issueIdOrKey: 'CHECKOUT-9' }, 11 * 60_000)).toBe(false); // expired
  });
  it('issue links, worklogs and reactions run without asking', () => {
    for (const t of ['mcp__claude_ai_Atlassian__createIssueLink', 'mcp__claude_ai_Atlassian__addWorklogToJiraIssue', 'mcp__claude_ai_Slack__slack_add_reaction']) expect(classify(t, {}).decision).toBe('allow');
  });
});

describe('session hook: what needs a keypress, what is refused, everything else runs', () => {
  it('ordinary shell, loops, redirects and reads run without asking', () => {
    for (const cmd of ['ls -la', 'for d in .wt-* *-sec*; do echo $d; done 2>/dev/null | head', 'git fetch origin --quiet && git log --oneline -3',
      'VAR=1 node x.js > out.txt', 'curl -s https://example.com', 'mkdir -p a && cd a', 'git commit -m "x"', 'gh pr view 12', 'gh pr checks 12', 'rm -rf node_modules', 'rm -rf ./build']) {
      expect(c(cmd), cmd).toBe('allow');
    }
  });
  it('branch pushes and opening PRs run; other GitHub writes ask', () => {
    for (const cmd of ['git push -u origin feat/x', 'git -C ../wt push origin HEAD', 'cd ../x && git push', 'gh pr create --fill', 'gh pr edit 5 --title x', 'gh pr ready 5']) {
      expect(c(cmd), cmd).toBe('allow');
    }
    for (const cmd of ['gh pr merge 5', 'gh pr comment 5 -b hi', 'gh pr close 5',
      'gh api repos/o/r/issues -X POST -f title=x', 'gh issue create -t x']) {
      expect(c(cmd), cmd).toBe('ask');
    }
    expect(c('gh api repos/o/r/pulls')).toBe('allow');
    for (const cmd of ['gh api -X GET search/code -f q="org:o x" -f per_page=100', 'gh api --method=GET search/code -f q=x', "gh api -X 'GET' search/code -F page=2"]) {
      expect(c(cmd), cmd).toBe('allow');
    }
    for (const cmd of ['gh api repos/o/r/pulls/1 -X PATCH', 'gh api --method DELETE repos/o/r/git/refs/heads/x', 'gh api graphql -f query=x']) {
      expect(c(cmd), cmd).toBe('ask');
    }
  });
  it('refuses force-push to protected branches, rm -rf of / or ~, gh repo delete', () => {
    expect(c('git push --force origin main')).toBe('deny');
    expect(c('git push -f origin releases/stable')).toBe('deny');
    expect(c('git push origin +HEAD:master')).toBe('deny');
    expect(c('git push --force origin feat/x')).toBe('ask');
    expect(c('rm -rf ~')).toBe('deny');
    expect(c('rm -rf /')).toBe('deny');
    expect(c('rm -fr $HOME/')).toBe('deny');
    expect(c('gh repo delete o/r --yes')).toBe('deny');
  });
  it("Workstation's own repo: your branch pushes without asking; pushing main asks (UPDATE.md)", () => {
    const repo = path.resolve(import.meta.dirname, '..');
    // A plain push is your own branch's (u/<login>) unless this checkout is the owner's main.
    const plain = execFileSync('git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim() === 'main' ? 'ask' : 'allow';
    expect(c('git push', repo)).toBe(plain);
    expect(c('git push', path.join(repo, 'web'))).toBe(plain);
    expect(c('git push origin main', repo)).toBe('ask');
    expect(c(`cd ${repo} && git push origin HEAD:main`, '/tmp')).toBe('ask');
  });
  it('Jira / Slack writes ask; reads and Slack drafts run', () => {
    expect(classify('mcp__claude_ai_Atlassian__addCommentToJiraIssue', {}).decision).toBe('ask');
    expect(classify('mcp__claude_ai_Atlassian__transitionJiraIssue', {}).decision).toBe('ask');
    expect(classify('mcp__claude_ai_Slack__slack_send_message', {}).decision).toBe('ask');
    expect(classify('mcp__claude_ai_Atlassian__getJiraIssue', {}).decision).toBe('allow');
    // A saved key goes into one command only after one keypress; the prompt names the key and the command.
    expect(classify('mcp__workstation__secret_run', { key: 'core DB (PROD)', command: 'psql -c "select 1"' })).toEqual({ decision: 'ask', reason: 'use the saved key "core DB (PROD)" in: psql -c "select 1"' });
    expect(new RegExp(`^(${GATE_MATCHER})$`).test('mcp__workstation__secret_run')).toBe(true);
    expect(classify('mcp__workstation__atlas_find', {}).decision).toBe('allow');
    expect(classify('mcp__claude_ai_Slack__slack_send_message_draft', {}).decision).toBe('allow');
    expect(classify('Write', { file_path: '/x' }).decision).toBe('allow');
  });
  it('the matcher covers every gated tool', () => {
    const re = new RegExp(`^(${GATE_MATCHER})$`);
    expect(re.test('Bash')).toBe(true);
    expect(re.test('mcp__claude_ai_Atlassian__addCommentToJiraIssue')).toBe(true);
    expect(re.test('mcp__claude_ai_Slack__slack_send_message')).toBe(true);
    expect(re.test('Read')).toBe(false);
    expect(re.test('AskUserQuestion')).toBe(true); // reported so the page can answer it
  });
});

describe('transcript reader', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-proj-'));
  afterEach(() => setProjectsRoot(root));
  const sid = '2f382d6b-761a-42a6-96cc-3136510b0276';
  const lines = [
    { type: 'user', message: { role: 'user', content: 'Investigate CHECKOUT-1' }, timestamp: '2026-11-29T10:00:00Z' },
    { type: 'user', isMeta: true, message: { role: 'user', content: 'skill text' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] }, timestamp: '2026-11-29T10:00:01Z' },
    { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent noise' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] }, timestamp: '2026-11-29T10:00:02Z' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: '/w/report.html', content: 'x' } }] } },
    { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation that ran out of context.' } }, // not his (PM #37)
    { type: 'user', message: { content: [{ type: 'text', text: 'This session is being continued from a previous conversation that ran out of context.' }] } },
    { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
    { type: 'ai-title', aiTitle: 'x' },
  ];

  it('turns JSONL into prompts, text and tool rows (results paired, sidechains and meta skipped)', () => {
    const st = new TranscriptState();
    st.feed(lines.map((l) => JSON.stringify(l)).join('\n'));
    expect(st.items.map((i) => i.k)).toEqual(['user', 'text', 'tool', 'tool', 'note']);
    expect(st.items[2]).toMatchObject({ name: 'Bash', status: 'ok', result: 'a.txt' });
    expect(st.items[3]).toMatchObject({ name: 'Write', status: 'running' });
    expect(st.files).toEqual(['/w/report.html']);
  });

  it('reads incrementally and holds back a half-written line', () => {
    setProjectsRoot(root);
    const cwd = '/Users/me/oncall-work/issues/CHECKOUT-1';
    const dir = path.join(root, projectDirName(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(f, JSON.stringify(lines[0]) + '\n' + JSON.stringify(lines[2]).slice(0, 20));
    expect(findTranscript(sid, cwd)).toBe(f);
    expect(readTranscript(f).items).toHaveLength(1);
    fs.writeFileSync(f, [lines[0], lines[2], lines[4]].map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(readTranscript(f).items.map((i) => i.k)).toEqual(['user', 'text', 'tool']);
  });
});

describe('resumable Claude terminals (tmux mocked)', () => {
  function setup() {
    const ctx = tmpCtx();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-proj-'));
    setProjectsRoot(root);
    const live = new Map<string, { dead: boolean; cmd: string }>();
    const calls: string[][] = [];
    let capture = '';
    setTmuxExec(async (_b, a): Promise<ExecResult> => {
      calls.push(a);
      if (a[0] === 'new-session') live.set(a[3], { dead: false, cmd: '2.1.332' });
      if (a[0] === 'kill-session') live.delete(a[2].slice(1));
      if (a[0] === 'has-session') return { code: live.has(a[2].slice(1)) ? 0 : 1, stdout: '', stderr: '' };
      if (a[0] === 'list-panes') return { code: 0, stdout: [...live].map(([s, p]) => `${s}\t${Math.floor(Date.now() / 1000)}\t${p.dead ? 1 : 0}\t${p.cmd}\t0`).join('\n'), stderr: '' };
      if (a[0] === 'capture-pane') return { code: 0, stdout: capture, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const cfg = { ...terminalsConfig({}), tmuxBin: '/fake/tmux', repoRoots: [], consoleDev: { ...terminalsConfig({}).consoleDev, cwd: home, autoStart: false } };
    const t = new Terminals(ctx.store.db, cfg, () => {}, home);
    return { t, home, root, live, calls, setCapture: (s: string) => { capture = s; } };
  }
  afterEach(() => { setTmuxExec(null); });

  const cmdOf = (calls: string[][]) => calls.filter((c) => c[0] === 'new-session').map((c) => c.find((x) => x.startsWith('exec claude'))!);

  it('starts with a known session id, resumes it after the session is gone, starts fresh only when the transcript is missing', async () => {
    const { t, home, root, live, calls } = setup();
    const v = await t.start({ name: 'Housekeeping', cwd: home, prompt: 'hello there' });
    const sid = t.row(v.id)!.claude_session_id!;
    expect(cmdOf(calls)[0]).toBe(`exec claude --dangerously-skip-permissions --session-id ${sid} -- "$OC_PROMPT"`);
    const ns = calls.find((c) => c[0] === 'new-session')!;
    expect(ns).toContain('OC_PROMPT=hello there');
    expect(ns).toContain(`OC_TERMINAL=${v.id}`);
    // Reboot: tmux is gone. No transcript yet → same id, fresh.
    live.clear();
    expect(await t.restoreAll()).toBe(1);
    expect(cmdOf(calls)[1]).toBe(`exec claude --dangerously-skip-permissions --session-id ${sid}`);
    // With a transcript on disk → --resume.
    const dir = path.join(root, path.basename(fs.realpathSync(home)) ? fs.realpathSync(home).replace(/[^A-Za-z0-9]/g, '-') : '');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), '{}\n');
    live.clear();
    await t.restoreAll();
    expect(cmdOf(calls)[2]).toBe(`exec claude --dangerously-skip-permissions --resume ${sid}`);
    expect(t.row(v.id)!.resumed_at).toBeTruthy();
    // Stopped on purpose → not restored.
    await t.stop(v.id);
    expect(await t.restoreAll()).toBe(0);
  });

  it('after a reboot restores at most `limit` sessions (most recent first); the rest are left stopped', async () => {
    const { t, home, live } = setup();
    const ids: number[] = [];
    for (const n of [1, 2, 3]) { ids.push((await t.start({ name: `S${n}`, cwd: home })).id); await new Promise((r) => setTimeout(r, 5)); }
    live.clear();
    expect(await t.restoreAll(2)).toBe(2);
    expect(ids.map((id) => t.row(id)!.want_running)).toEqual([0, 1, 1]); // the oldest waits to be opened
  });

  it('send pastes multi-line text into a running session, and starts a stopped one with it as the first prompt', async () => {
    const { t, home, live, calls } = setup();
    const v = await t.start({ name: 'x', cwd: home });
    calls.length = 0;
    expect(await t.send(v.id, 'line one\nline two')).toBe('sent');
    expect(calls.find((c) => c[0] === 'set-buffer')).toEqual(['set-buffer', '-b', 'ws-x', '--', 'line one\nline two']);
    expect(calls.find((c) => c[0] === 'paste-buffer')).toContain('-p');
    live.clear();
    expect(await t.send(v.id, 'are you there?')).toBe('started');
    expect(calls.filter((c) => c[0] === 'new-session').pop()).toContain('OC_PROMPT=are you there?');
  });

  it('a message to a stopped session that resumes is typed after its connectors had time, not as the first prompt (#64)', async () => {
    const { t, home, root, live, calls } = setup();
    (t.cfg as { resumeTypeDelaySec: number }).resumeTypeDelaySec = 0.03;
    const v = await t.start({ name: 'x', cwd: home });
    const sid = t.row(v.id)!.claude_session_id!;
    const dir = path.join(root, fs.realpathSync(home).replace(/[^A-Za-z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), '{}\n');
    live.clear();
    calls.length = 0;
    expect(await t.send(v.id, 'Re-check this item now')).toBe('started');
    const ns = calls.find((c) => c[0] === 'new-session')!;
    expect(ns.find((x) => x.startsWith('exec claude'))).toBe(`exec claude --dangerously-skip-permissions --resume ${sid}`);
    expect(ns.some((x) => x.startsWith('OC_PROMPT='))).toBe(false);
    expect(calls.some((c) => c[0] === 'set-buffer')).toBe(false); // not yet
    await new Promise((r) => setTimeout(r, 120));
    expect(calls.find((c) => c[0] === 'set-buffer')).toEqual(['set-buffer', '-b', 'ws-x', '--', 'Re-check this item now']);
  });

  it('answers the permission prompt only when Claude is asking', async () => {
    const { t, home, calls, setCapture } = setup();
    const v = await t.start({ name: 'x', cwd: home });
    await expect(t.answerPrompt(v.id, true)).rejects.toThrow(/isn’t asking/);
    setCapture(' Do you want to proceed?\n ❯ 1. Yes\n   2. No');
    await t.answerPrompt(v.id, true);
    await t.answerPrompt(v.id, false);
    expect(calls.filter((c) => c[0] === 'send-keys').map((c) => c[3])).toEqual(['1', 'Escape']);
  });

  it('answers a question dialog by its option numbers, then Submit when there are several questions', async () => {
    const { t, home, calls, setCapture } = setup();
    const v = await t.start({ name: 'x', cwd: home });
    await expect(t.answerQuestion(v.id, [2])).rejects.toThrow(/isn’t asking/);
    setCapture('  Pick a colour\n  ❯ 1. Red\n    2. Green\n  ↑/↓ to navigate · enter to select · esc to cancel');
    await expect(t.answerQuestion(v.id, [0])).rejects.toThrow(/option/);
    await t.answerQuestion(v.id, [2]);
    expect(calls.filter((c) => c[0] === 'send-keys').map((c) => c[3])).toEqual(['2']);
    calls.length = 0;
    await t.answerQuestion(v.id, [2, 1]);
    expect(calls.filter((c) => c[0] === 'send-keys').map((c) => c[3])).toEqual(['2', '1', '1']);
  });

  it('never splices unsafe values into the shell string', () => {
    expect(() => newSessionArgs('x', '/a', 'claude', '/bin/zsh', { sessionId: 'not-a-uuid; rm -rf ~', resume: false })).toThrow(/session id/);
    expect(() => newSessionArgs('x', '/a', 'claude', '/bin/zsh', { sessionId: '11111111-2222-4333-8444-555555555555', resume: false, settings: '/a b/$(id)' })).toThrow(/unsafe/);
    expect(() => newSessionArgs('x', '/a', 'claude', '/bin/zsh', undefined, { 'A;B': 'x' })).toThrow(/env/);
  });
});

describe('oncall-console MCP process', () => {
  it('its module graph never loads the store (the MCP process runs without --experimental-sqlite)', () => {
    const seen = new Set<string>();
    const walk = (f: string) => {
      if (seen.has(f)) return;
      seen.add(f);
      const src = fs.readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/from 'node:sqlite'/);
      for (const m of src.matchAll(/^import [^'\n]*'(\.[^']+\.ts)'/gm)) walk(path.resolve(path.dirname(f), m[1]));
    };
    walk(path.resolve(import.meta.dirname, '../server/sessions/mcp.ts'));
    expect(seen.size).toBeGreaterThan(2);
  });

  it('a running session learns tools the console added since it started (tools/list_changed, #32)', async () => {
    const owner = { type: 'session' as const, id: 9 };
    const list = { current: [{ name: 'old_tool' }] };
    const h = createHandler(owner, async () => 'ok', list);
    expect((await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) as { result: { capabilities: { tools: { listChanged: boolean } } } }).result.capabilities.tools.listChanged).toBe(true);
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (u: string) => { urls.push(String(u)); return new Response(JSON.stringify({ tools: [{ name: 'old_tool' }, { name: 'new_tool' }] })); }) as typeof fetch;
    try {
      expect(await refreshTools('http://127.0.0.1:1', owner, 't', list)).toBe(true);
      expect(await refreshTools('http://127.0.0.1:1', owner, 't', list)).toBe(false); // unchanged: no second notice
    } finally { globalThis.fetch = realFetch; }
    expect(urls[0]).toBe('http://127.0.0.1:1/api/sessions/mcp-tools/session/9');
    const listed = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name)).toEqual(['old_tool', 'new_tool']);
  });

  it('every session (issue or not) gets the data sources, through the session data endpoints', async () => {
    for (const o of [{ type: 'issue', id: 1 }, { type: 'session', id: 9 }] as const)
      expect(toolsFor(o).map((t) => t.name)).toEqual(expect.arrayContaining(['data_sources', 'data_tables', 'data_describe', 'data_indexes', 'data_query']));
    const calls: [string, string, unknown][] = [];
    const call = async (method: string, p: string, body?: unknown) => {
      calls.push([method, p, body]);
      if (p === '/api/data/sources') return { sources: [{ ref: '1', name: 'gokwik_db @ prod-db', type: 'postgres', env: 'prod', db: 'gokwik_db', host: 'h', user: 'u' }] };
      if (p.endsWith('/query')) return { columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, ms: 3, extra: 'x' };
      return { ok: true };
    };
    expect(await dataTool(call, 'data_sources', {})).toEqual([{ source: '1', name: 'gokwik_db @ prod-db', type: 'postgres', env: 'prod', database: 'gokwik_db', connection: 'not tried yet' }]);
    expect(await dataTool(call, 'data_query', { source: 'GOKWIK_DB @ prod-db', query: 'select 1' })).toEqual({
      source: 'gokwik_db @ prod-db', env: 'prod', columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, affected: null, ms: 3 });
    await dataTool(call, 'data_describe', { source: '1', table: 'orders' });
    await dataTool(call, 'data_tables', { source: '1' });
    await dataTool(call, 'data_indexes', { source: '1', table: 'public.orders' });
    // queries go through /api/data/session/* (env-governed guard, 10 s, logged as Claude's); never the UI's /run
    expect(calls.filter(([, p]) => p !== '/api/data/sources')).toEqual([
      ['POST', '/api/data/session/1/query', { query: 'select 1' }],
      ['GET', '/api/data/agent/1/columns?table=orders', undefined],
      ['GET', '/api/data/sources/1/tables', undefined],
      ['GET', '/api/data/session/1/indexes?table=public.orders', undefined],
    ]);
    await expect(dataTool(call, 'data_query', { source: 'nope', query: 'select 1' })).rejects.toThrow(/No data source "nope". Sources: 1 \(gokwik_db @ prod-db\)/);
    await expect(dataTool(call, 'data_query', { source: '1', query: ' ' })).rejects.toThrow(/Give a query/);
    // the MCP handler routes data tools to the backend for a plain session too
    const seen: string[] = [];
    const h = createHandler({ type: 'session', id: 9 }, async (tool) => { seen.push(tool); return 'ok'; });
    const r = await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'data_query', arguments: { source: '1', query: 'select 1' } } });
    expect(seen).toEqual(['data_query']);
    expect(JSON.stringify(r)).toContain('"isError":false');
    const plain = toolsFor({ type: 'session', id: 9 });
    expect(plain.map((t) => t.name)).toEqual(expect.arrayContaining(['console_issues', 'propose_reply', 'set_status']));
    for (const n of ['propose_reply', 'set_status']) expect((plain.find((t) => t.name === n)!.inputSchema as { required: string[] }).required).toContain('issue');
    expect((toolsFor({ type: 'issue', id: 1 }).find((t) => t.name === 'set_status')!.inputSchema as { required: string[] }).required).not.toContain('issue');
    expect(DATA_TOOLS.map((t) => t.name)).toEqual(['data_sources', 'data_tables', 'data_describe', 'data_indexes', 'data_query']);
  });
});

describe('sessions: one list for terminals and dev work', () => {
  async function setup(ghOut = '{}') {
    const { Sessions } = await import('../server/sessions/service.ts');
    const { setGhExec } = await import('../server/github.ts');
    setGhExec(async () => ({ code: 0, stdout: ghOut, stderr: '' }));
    const ctx = tmpCtx();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-home-'));
    const live = new Set<string>();
    const calls: string[][] = [];
    setTmuxExec(async (_b, a): Promise<ExecResult> => {
      calls.push(a);
      if (a[0] === 'new-session') live.add(a[3]);
      if (a[0] === 'has-session') return { code: live.has(a[2].slice(1)) ? 0 : 1, stdout: '', stderr: '' };
      if (a[0] === 'list-panes') return { code: 0, stdout: [...live].map((s) => `${s}\t${Math.floor(Date.now() / 1000)}\t0\t2.1.332\t0`).join('\n'), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    });
    const cfg = { ...terminalsConfig({}), tmuxBin: '/fake/tmux', repoRoots: [], consoleDev: { ...terminalsConfig({}).consoleDev, cwd: home, autoStart: false } };
    const terminals = new Terminals(ctx.store.db, cfg, () => {}, home);
    return { sessions: new Sessions(ctx, terminals), terminals, calls, home, setGhExec, ctx, live };
  }
  const promptOf = (calls: string[][]) => calls.filter((c) => c[0] === 'new-session').pop()!.find((x) => x.startsWith('OC_PROMPT='));
  const systemOf = (calls: string[][]) => calls.filter((c) => c[0] === 'new-session').pop()!.find((x) => x.startsWith('OC_SYSTEM='));

  it('a quick check starts unnamed in its own folder, names itself, and is never deleted by itself; ☆ pins a session', async () => {
    const { sessions, terminals, calls, home, ctx, live } = await setup();
    (ctx.config.sessions as { workRoot: string }).workRoot = home;
    await expect(sessions.quick('  ')).rejects.toThrow(msg('session.quickEmpty'));
    const link = 'https://x.slack.com/archives/C1/p1?thread_ts=1.2';
    const q = await sessions.quick(link);
    expect(q.cwd.startsWith(path.join(fs.realpathSync(home), 'quick'))).toBe(true);
    expect(promptOf(calls)).toBe(`OC_PROMPT=Quick check: ${link}`);
    expect(systemOf(calls)).toContain('quick check');
    expect(systemOf(calls)).not.toContain('checkout-dev skill and follow');
    await sessions.mcp({ type: 'session', id: q.id }, 'set_title', { title: 'Slack · checkout not open on Qatwo' });
    expect(terminals.row(q.id)!.name).toBe('Slack · checkout not open on Qatwo');
    const old = new Date(Date.now() - 25 * 3_600_000).toISOString();
    ctx.store.db.prepare('UPDATE terminals SET updated_at = ?, quick_at = ? WHERE id = ?').run(old, old, q.id);
    live.clear(); // stopped a while ago
    await sessions.upkeep();
    expect(terminals.row(q.id)).not.toBeNull(); // deleting is by hand only (21 Dec)
    sessions.star(q.id, true);
    expect(terminals.row(q.id)!.starred_at).toBeTruthy();
    sessions.star(q.id, false);
    expect(terminals.row(q.id)!.starred_at).toBeNull();
  });

  it('no description = a plain Claude session; a description or Jira key starts the work with the dev workflow', async () => {
    const { sessions, terminals, calls, home } = await setup();
    const plain = await sessions.create({ name: 'scratch', cwd: home });
    expect(promptOf(calls)).toBeUndefined();
    expect(calls.filter((c) => c[0] === 'new-session').pop()!.find((x) => x.startsWith('exec claude'))).toContain('--mcp-config');
    const work = await sessions.create({ name: '', cwd: home, description: 'fix the guard, see CHECKOUT-77' });
    // The conversation shows only his words; the workflow lives in the system prompt (rebuilt on every start/resume).
    expect(promptOf(calls)).toBe('OC_PROMPT=fix the guard, see CHECKOUT-77');
    expect(systemOf(calls)).toContain('checkout-dev');
    expect(calls.filter((c) => c[0] === 'new-session').pop()!.find((x) => x.startsWith('exec claude'))).toContain('--append-system-prompt "$OC_SYSTEM"');
    expect(terminals.row(work.id)).toMatchObject({ jira_key: 'CHECKOUT-77', note: 'fix the guard, see CHECKOUT-77', name: 'CHECKOUT-77' });
    expect(terminals.row(plain.id)!.note).toBeNull();
  });

  it('Restart = fresh conversation: the session writes a handoff, the new conversation starts by reading it', async () => {
    const { sessions, terminals, calls, home } = await setup();
    const v = await sessions.create({ name: 'Housekeeping', cwd: home });
    const oldSid = terminals.row(v.id)!.claude_session_id;
    const done = sessions.freshStart(v.id, { timeoutMs: 2000, pollMs: 20 });
    // The running session gets the handoff request typed in; we play the session and write the file it names.
    await new Promise((r) => setTimeout(r, 40));
    const asked = calls.find((c) => c[0] === 'set-buffer')?.[4] ?? '';
    const file = asked.match(/write a handoff to (\S+\.md)/)![1];
    fs.writeFileSync(file, '- commit abc123 fix x\n');
    expect(await done).toEqual({ handoff: file });
    const row = terminals.row(v.id)!;
    expect(row.claude_session_id).not.toBe(oldSid); // a new conversation
    expect(promptOf(calls)).toContain(`Read the handoff ${file}`);
  });

  it('a stuck session that writes no handoff still gets a fresh start', async () => {
    const { sessions, terminals, calls, home } = await setup();
    const v = await sessions.create({ name: 'Stuck', cwd: home });
    const oldSid = terminals.row(v.id)!.claude_session_id;
    expect(await sessions.freshStart(v.id, { timeoutMs: 80, pollMs: 20 })).toEqual({ handoff: null });
    expect(terminals.row(v.id)!.claude_session_id).not.toBe(oldSid);
    expect(promptOf(calls)).toContain('left no handoff');
  });

  it('task journey: PR roles, report_stage (tested, your step), a quick check that opens PRs grows up, Sent trail, Link ticket (21 Dec)', async () => {
    const { setTeam, team } = await import('../server/team.ts');
    const { TEST_TEAM } = await import('./fixtures/team.ts');
    setTeam({ ...team(), route: [{ name: 'Laptop' }, { name: 'UAT', branch: 'releases/stable', blockers: [{ text: 'approve in Jenkins', link: 'https://jenkins.example/' }] }] });
    try {
      const { sessions, terminals, home, ctx } = await setup();
      (ctx.config.sessions as { workRoot: string }).workRoot = home;
      const q = await sessions.quick('find the wallet curl');
      await sessions.mcp({ type: 'session', id: q.id }, 'report_prs', { prs: ['https://github.com/o/r/pull/1'], role: 'feature' });
      await sessions.mcp({ type: 'session', id: q.id }, 'report_prs', { prs: ['https://github.com/o/r/pull/2'], role: 'others' });
      expect(terminals.row(q.id)!.quick_at).toBeNull(); // it opened PRs: dev work now, so Finish wraps it up
      const v = await sessions.view(q.id);
      expect(v.prs.map((p) => [p.url.slice(-1), p.role])).toEqual([['1', 'feature'], ['2', 'others']]);
      await expect(sessions.mcp({ type: 'session', id: q.id }, 'report_stage', { stage: 'Mars' })).rejects.toThrow(/Laptop, UAT/);
      await sessions.mcp({ type: 'session', id: q.id }, 'report_stage', { stage: 'laptop', tested: true, screenshots: ['/tmp/a.png', 'rel.png'] });
      await sessions.mcp({ type: 'session', id: q.id }, 'report_stage', { stage: 'UAT', needs_you: 'approve the UAT step', link: 'javascript:x' });
      let st = (await sessions.view(q.id)).stages;
      expect(st.Laptop).toMatchObject({ tested: true, screenshots: ['/tmp/a.png'] });
      expect(st.UAT).toMatchObject({ needs_you: 'approve the UAT step', link: null });
      await sessions.mcp({ type: 'session', id: q.id }, 'report_stage', { stage: 'UAT', tested: true });
      st = (await sessions.view(q.id)).stages;
      expect(st.UAT).toMatchObject({ tested: true, needs_you: null });
      // a gated write ran (you approved it): one Sent line; other tool events change nothing
      sessions.onHook({ terminal: q.id, event: 'PostToolUse', tool_name: 'mcp__claude_ai_Slack__slack_send_message', tool_input: { channel_id: 'C1', thread_ts: '1.2', message: 'Deployed on prod' } });
      expect((await sessions.view(q.id)).sent.map((x) => x.what)).toEqual(['Slack channel thread: Deployed on prod']);
      await expect(Promise.resolve().then(() => sessions.setTicket(q.id, 'nope'))).rejects.toThrow(msg('session.badTicket'));
      sessions.setTicket(q.id, 'https://gokwik.atlassian.net/browse/checkout-31008');
      expect(terminals.row(q.id)!.jira_key).toBe('CHECKOUT-31008');
    } finally { setTeam(TEST_TEAM); }
  });

  it('Finish: dev work gets the wrap-up typed, is hidden meanwhile and removed when that turn ends; other sessions go at once (21 Dec)', async () => {
    const { sessions, terminals, calls, home } = await setup();
    const dev = await sessions.create({ name: 'dev', cwd: home, description: 'do it' });
    await sessions.finish(dev.id);
    expect(terminals.row(dev.id)!.done).toBe(1);
    expect(calls.filter((c) => c[0] === 'set-buffer').pop()?.[4]).toContain('work is done — wrap up');
    sessions.onHook({ terminal: dev.id, event: 'Stop' }); // a turn that was already running ends: still there
    expect(terminals.row(dev.id)).toBeTruthy();
    sessions.onHook({ terminal: dev.id, event: 'UserPromptSubmit' });
    sessions.onHook({ terminal: dev.id, event: 'Stop' });
    await new Promise((r) => setTimeout(r, 5));
    expect(terminals.row(dev.id)).toBeFalsy();
    const plain = await sessions.create({ name: 'plain', cwd: home });
    await sessions.finish(plain.id);
    expect(terminals.row(plain.id)).toBeFalsy();
  });

  it('report_prs keeps GitHub PR URLs only; a task has no closed state: it stays when its PRs merge', async () => {
    const merged = JSON.stringify({ title: 'fix', state: 'MERGED', statusCheckRollup: [{ conclusion: 'SUCCESS' }] });
    const { sessions, terminals, home, setGhExec } = await setup(merged);
    const v = await sessions.create({ name: 'w', cwd: home, description: 'do it' });
    await expect(sessions.mcp({ type: 'session', id: v.id }, 'report_prs', { prs: ['https://evil.example/pull/1'] })).rejects.toThrow(/GitHub PR URLs/);
    await sessions.mcp({ type: 'session', id: v.id }, 'report_prs', { prs: ['https://github.com/o/r/pull/12#x'] });
    expect(JSON.parse(terminals.row(v.id)!.prs_json!)).toEqual(['https://github.com/o/r/pull/12']);
    expect(opened).toEqual(['https://github.com/o/r/pull/12']); // a new PR opens once — through the fake, never the real browser
    await new Promise((r) => setTimeout(r, 5));
    const mergedAt = new Date().toISOString(); // merged after the session was last used: still open (21 Dec)
    setGhExec(async () => ({ code: 0, stdout: JSON.stringify({ title: 'fix', state: 'MERGED', mergedAt, statusCheckRollup: [{ conclusion: 'SUCCESS' }] }), stderr: '' }));
    await new Promise((r) => setTimeout(r, 5));
    await sessions.refreshPrs(v.id);
    expect(terminals.row(v.id)!.done).toBe(0);
    // typing into it counts as using it; Workstation's own prompts don't
    terminals.lastSent.set(v.id, Date.now());
    const usedBefore = terminals.row(v.id)!.used_at;
    sessions.onHook({ terminal: v.id, event: 'UserPromptSubmit' });
    expect(terminals.row(v.id)!.used_at).toBe(usedBefore);
    terminals.lastSent.set(v.id, Date.now() - 60_000);
    sessions.onHook({ terminal: v.id, event: 'UserPromptSubmit' });
    expect(terminals.row(v.id)!.used_at! >= (usedBefore ?? '')).toBe(true); // you typed: the Tasks list sorts it to the top
    await expect(sessions.mcp({ type: 'session', id: v.id }, 'mark_done', {})).rejects.toThrow(); // only the PM pass marks itself done
    // #96: a PM pass opening the page to look isn't you using it
    const before = terminals.row(v.id)!.used_at;
    sessions.pm = { running: () => 77 } as never;
    sessions.markOpened(v.id);
    expect(terminals.row(v.id)!.used_at).toBe(before);
    sessions.pm = null;
    await new Promise((r) => setTimeout(r, 3));
    sessions.markOpened(v.id);
    expect(terminals.row(v.id)!.used_at! > before!).toBe(true);
    setGhExec(null);
  });

  it('Test grants one /deploy comment, types the recipe line, and report_test fills the strip; Attach types the upload', async () => {
    const { sessions, calls, home, ctx } = await setup();
    (ctx as { dataDir: string }).dataDir = home;
    const v = await sessions.create({ name: '', cwd: home, description: 'fix CHECKOUT-77' });
    await sessions.startTest(v.id, 1_000);
    expect(fs.readFileSync(path.join(home, 'sessions', 'grants', `${v.id}-deploy`), 'utf8')).toBe(`${1_000 + 3 * 3600_000}\n/deploy`);
    expect(calls.filter((c) => c[0] === 'set-buffer').pop()?.[4]).toContain('approved exactly one such comment');
    expect((await sessions.view(v.id)).test).toMatchObject({ state: 'running', steps: [] });
    await expect(sessions.attachTest(v.id)).rejects.toThrow(/Nothing to attach/);
    await sessions.mcp({ type: 'session', id: v.id }, 'report_test', {
      steps: [{ name: 'deploy', ok: true }, { name: 'logs', ok: false, note: '500 on /order' }], screenshots: ['/tmp/a.png', 'relative.png'], report: '/tmp/r.md' });
    const view = await sessions.view(v.id);
    expect(view.test).toMatchObject({ state: 'failed', screenshots: ['/tmp/a.png'], report: '/tmp/r.md', steps: [{ name: 'deploy', ok: true, note: null }, { name: 'logs', ok: false, note: '500 on /order' }] });
    expect(view.jira_key).toBe('CHECKOUT-77');
    await sessions.attachTest(v.id);
    expect(calls.filter((c) => c[0] === 'set-buffer').pop()?.[4]).toBe('Attach these test screenshots to CHECKOUT-77 (Jira → Add attachment; no comment, no transition), then read the ticket back to check they are there: /tmp/a.png');
    await expect(sessions.mcp({ type: 'session', id: v.id }, 'report_test', { steps: [] })).rejects.toThrow(/test step/);
  });

  it('review session: one per PR, propose_review fills the card, Post sends exactly the ticked findings, new commits ask once', async () => {
    const { sessions, terminals, calls, home } = await setup('{"state":"OPEN"}');
    const { setGhExec } = await import('../server/github.ts');
    let head = 'a'.repeat(40);
    const posts: string[] = [];
    setGhExec(async (args, stdin) => {
      if (args[0] === 'pr') return { code: 0, stdout: '{"state":"OPEN"}', stderr: '' };
      if (args.includes('.head.sha')) return { code: 0, stdout: head, stderr: '' };
      if (args.includes('POST')) { posts.push(stdin!); return { code: 0, stdout: '{"id":5,"html_url":"https://github.com/o/r/pull/3#r5"}', stderr: '' }; }
      if (args[1].endsWith('/comments')) return { code: 0, stdout: String(JSON.parse(posts[0]).comments.length), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ state: 'APPROVED', body: JSON.parse(posts[0]).body }), stderr: '' };
    });
    const url = 'https://github.com/o/r/pull/3';
    const v = await sessions.startReview(url);
    expect((await sessions.startReview(url)).id).toBe(v.id);
    expect(terminals.row(v.id)!.name).toBe('Review r#3');
    expect(promptOf(calls)).toContain(`Review ${url}`);
    await expect(sessions.postReview(v.id, { verdict: 'APPROVE', body: 'x', findings: [] })).rejects.toThrow(/no proposed review/);
    await sessions.mcp({ type: 'session', id: v.id }, 'propose_review', { verdict: 'APPROVE', summary: 'Fine.', findings: [{ path: 'a.ts', line: 3, body: 'nit' }, { path: 'b.ts', line: 4, body: 'also' }] });
    expect((await sessions.view(v.id)).reviews[0]).toMatchObject({ proposed: true, verdict: 'APPROVE', head: head, findings: [{ id: 1 }, { id: 2 }] });
    const out = await sessions.postReview(v.id, { verdict: 'APPROVE', body: 'Fine.', findings: [{ id: 2, body: 'also, reworded' }] });
    expect(JSON.parse(posts[0]).comments).toEqual([{ path: 'b.ts', line: 4, side: 'RIGHT', body: 'also, reworded' }]);
    expect(out.posted).toMatchObject({ verdict: 'APPROVE', comments: 1 });
    // New commits: one re-review line, not one per poll.
    head = 'b'.repeat(40);
    await sessions.refreshPrs(v.id);
    await sessions.refreshPrs(v.id);
    expect(calls.filter((c) => c[0] === 'set-buffer' && c[4].startsWith('New commits on'))).toHaveLength(1);
    // A follow-up proposal keeps the posted review as the standing one (30542: re-proposed comments wiped the approvals).
    await sessions.mcp({ type: 'session', id: v.id }, 'propose_review', { verdict: 'COMMENT', summary: 'Readability.', findings: [{ path: 'a.ts', line: 3, body: 'rename' }] });
    expect((await sessions.view(v.id)).reviews[0]).toMatchObject({ verdict: 'COMMENT', posted: null, last: { verdict: 'APPROVE', comments: 1 } });
    await expect(sessions.mcp({ type: 'session', id: (await sessions.create({ name: 'w', cwd: home })).id }, 'propose_review', { verdict: 'APPROVE', summary: 'x', findings: [] })).rejects.toThrow(/review sessions/);
    setGhExec(null);
  });

  it('one review session per ticket covers all its PRs: one card each, propose_review picks by pr, Post sends to that PR (#98)', async () => {
    const { sessions, terminals, calls } = await setup('{"state":"OPEN"}');
    const { setGhExec } = await import('../server/github.ts');
    const posts: string[] = [];
    setGhExec(async (args) => {
      if (args.includes('.head.sha')) return { code: 0, stdout: 'a'.repeat(40), stderr: '' };
      if (args.includes('POST')) { posts.push(args[1]); return { code: 0, stdout: '{"id":5,"html_url":"https://github.com/o/api/pull/1666#r5"}', stderr: '' }; }
      if (args[1].endsWith('/comments')) return { code: 0, stdout: '0', stderr: '' };
      return { code: 0, stdout: JSON.stringify({ state: 'APPROVED', body: 'Core side is fine.' }), stderr: '' };
    });
    const [pdp, api, other] = ['o/pdp/pull/879', 'o/api/pull/1666', 'o/web/pull/12'].map((x) => `https://github.com/${x}`);
    const v = await sessions.startReview([pdp, api]);
    expect((await sessions.startReview(api)).id).toBe(v.id);
    expect(promptOf(calls)).toContain(`Review ${pdp} and ${api}`);
    const review = (pr: string | undefined, summary: string) => sessions.mcp({ type: 'session', id: v.id }, 'propose_review', { ...(pr ? { pr } : {}), verdict: 'APPROVE', summary, findings: [] });
    await expect(review(undefined, 'x')).rejects.toThrow(/give pr/);
    await review(pdp, 'App side is fine.');
    await review(api, 'Core side is fine.');
    await review(other, 'Found on the ticket.');
    expect((await sessions.view(v.id)).reviews.map((d) => [d.pr, d.summary])).toEqual([[pdp, 'App side is fine.'], [api, 'Core side is fine.'], [other, 'Found on the ticket.']]);
    expect(JSON.parse(terminals.row(v.id)!.prs_json!)).toEqual([pdp, api, other]);
    const out = await sessions.postReview(v.id, { pr: api, verdict: 'APPROVE', body: 'Core side is fine.', findings: [] });
    expect(posts).toEqual(['repos/o/api/pulls/1666/reviews']);
    expect(out.pr).toBe(api);
    expect((await sessions.view(v.id)).reviews.map((d) => !!d.posted)).toEqual([false, true, false]);
    setGhExec(null);
  });

  it('review session is named after the PR title and keeps its author (#88)', async () => {
    const { sessions, terminals } = await setup('{"state":"OPEN","title":"feat(checkout): send SDK device_info","author":{"login":"kanishk"}}');
    const v = await sessions.startReview('https://github.com/o/gokwik.pdp/pull/879');
    await sessions.refreshPrs(v.id);
    expect(terminals.row(v.id)!.name).toBe('Send SDK device_info');
    expect(JSON.parse(terminals.row(v.id)!.review_json!)[0].author).toBe('kanishk');
    await terminals.rename(v.id, 'my name');
    await sessions.refreshPrs(v.id);
    expect(terminals.row(v.id)!.name).toBe('my name'); // a name he gave it stays
  });

  it('review pickup: the first pass only records the backlog; later passes start new PRs in the queue, at most two', async () => {
    const { sessions, terminals, home, ctx, setGhExec } = await setup();
    (ctx as { dataDir: string }).dataDir = home;
    let urls = [1, 2].map((n) => `https://github.com/o/r/pull/${n}`);
    sessions.reviewUrls = async () => urls.map((u) => [u]);
    setGhExec(async () => ({ code: 0, stdout: '{"state":"OPEN"}', stderr: '' }));
    expect(await sessions.pickupReviews()).toEqual([]);
    urls = [...urls, ...[3, 4, 5].map((n) => `https://github.com/o/r/pull/${n}`)];
    expect(await sessions.pickupReviews()).toEqual(['https://github.com/o/r/pull/3', 'https://github.com/o/r/pull/4']);
    expect(await sessions.pickupReviews()).toEqual(['https://github.com/o/r/pull/5']);
    expect(await sessions.pickupReviews()).toEqual([]);
    expect(terminals.rows().filter((r) => r.review_json).length).toBe(3);
    setGhExec(null);
  });

  it('report_page keeps one entry per URL', async () => {
    const { sessions, terminals, home } = await setup();
    const v = await sessions.create({ name: 'w', cwd: home });
    await expect(sessions.mcp({ type: 'session', id: v.id }, 'report_page', { url: 'javascript:x', title: 't' })).rejects.toThrow(/https URL/);
    await sessions.mcp({ type: 'session', id: v.id }, 'report_page', { url: 'https://claude.ai/artifact/a', title: 'Design' });
    await sessions.mcp({ type: 'session', id: v.id }, 'report_page', { url: 'https://claude.ai/artifact/a', title: 'Design v2' });
    expect(JSON.parse(terminals.row(v.id)!.pages_json!)).toEqual([{ url: 'https://claude.ai/artifact/a', title: 'Design v2' }]);
  });

  it('the parallel cap counts just-launched sessions and running ones whose issue is still investigating', async () => {
    const { sessions, ctx, home } = await setup();
    (ctx as { dataDir: string }).dataDir = home;
    ctx.config.sessions.maxParallel = 2;
    const ids = [1, 2, 3].map((n) => ctx.store.insertIssue({ source: 'github', external_id: `o/sec#${n}`, title: `F${n}` })!);
    expect(await sessions.startIssue(ids[0], { auto: true })).toBe('started');
    expect(await sessions.startIssue(ids[1], { auto: true })).toBe('started');
    expect(await sessions.startIssue(ids[2], { auto: true })).toBe('busy'); // neither screen says "working" yet
    sessions.onHook({ terminal: sessions.issueRow(ids[0])!.id, event: 'Stop' });
    expect(await sessions.startIssue(ids[2], { auto: true })).toBe('busy'); // #1 is still investigating (no findings yet)
    ctx.store.transition(ids[0], 'ready', null, { result_json: null }); // findings proposed → its slot frees
    expect(await sessions.startIssue(ids[2], { auto: true })).toBe('started');
  });

  it('upkeep stops any session idle past idleStopMinutes, and the longest-idle at the live cap; never pinned, working or fresh', async () => {
    const { sessions, terminals, ctx } = await setup();
    ctx.config.sessions.maxLive = 3;
    const ago = (min: number) => Math.floor((Date.now() - min * 60_000) / 1000);
    const view = (id: number, claude: string, idleMin: number, extra: object = {}) => ({ id, tmux: `ws-${id}`, status: 'idle', claude, activity_at: ago(idleMin), pinned: 0, owner_type: 'issue', owner_id: null, ...extra });
    const views = [
      view(1, 'idle', 90),                 // past 60 min → stops (its issue isn't done: still stops)
      view(2, 'idle', 30), view(3, 'idle', 10), view(4, 'idle', 2),
      view(5, 'working', 120), view(6, 'idle', 500, { pinned: 1 }), view(7, 'asking', 300),
    ];
    const stopped: number[] = [];
    (terminals as unknown as { list: () => Promise<unknown[]> }).list = async () => views;
    (terminals as unknown as { stop: (id: number) => Promise<void> }).stop = async (id) => { stopped.push(id); };
    await sessions.upkeep();
    // 6 live (not the pinned one): #1 for idle time; then at the cap of 3, longest idle first while idle ≥ 5 min: #2, #3. #4 is too fresh.
    expect(stopped).toEqual([1, 2, 3]);
  });

  it('an idle session with a big context gets a fresh start with a handoff (10 Dec); a small or recent one does not', async () => {
    const { sessions, terminals, ctx, home } = await setup();
    const big = await sessions.create({ name: 'big', cwd: home });
    const small = await sessions.create({ name: 'small', cwd: home });
    const ago = (min: number) => Math.floor((Date.now() - min * 60_000) / 1000);
    (terminals as unknown as { list: () => Promise<unknown[]> }).list = async () => [big, small].map((v) => ({ ...v, status: 'idle', claude: 'idle', activity_at: ago(20) }));
    const files: Record<number, string> = {};
    for (const [v, tokens] of [[big, 710_000], [small, 200_000]] as const) {
      files[v.id] = path.join(home, `${v.id}.jsonl`);
      fs.writeFileSync(files[v.id], JSON.stringify({ message: { usage: { input_tokens: 5, cache_read_input_tokens: tokens, cache_creation_input_tokens: 100 } } }) + '\n');
    }
    (terminals as unknown as { transcriptFile: (r: { id: number }) => string }).transcriptFile = (r) => files[r.id];
    const fresh: number[] = [];
    sessions.freshStart = async (id: number) => { fresh.push(id); return { handoff: null }; };
    await sessions.upkeep();
    expect(fresh).toEqual([big.id]);
    ctx.config.sessions.autoFreshTokens = 0;
    await sessions.upkeep();
    expect(fresh).toEqual([big.id]);
    // Idle past idleStopMinutes: upkeep stops it, and must not wake it again with a handoff in the same pass.
    ctx.config.sessions.autoFreshTokens = 700_000;
    (terminals as unknown as { list: () => Promise<unknown[]> }).list = async () => [{ ...big, status: 'idle', claude: 'idle', activity_at: ago(90) }];
    (terminals as unknown as { stop: (id: number) => Promise<void> }).stop = async () => {};
    await sessions.upkeep();
    expect(fresh).toEqual([big.id]);
  });

  it('memory pressure above green: the queue and review pickup start nothing; relief stops the longest-idle session and kills leftovers', async () => {
    const { sessions, terminals, ctx } = await setup();
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-1', title: 'x' })!;
    sessions.pressure = () => 'yellow';
    expect(await sessions.startIssue(id, { auto: true })).toBe('busy');
    expect(await sessions.pickupReviews()).toEqual([]);
    // Its session already running: typing a line into it costs no memory, so it goes through (CHECKOUT-30841, 11 Dec).
    const typed: string[] = [];
    (sessions as unknown as { issueRow: () => unknown }).issueRow = () => ({ id: 9 });
    (terminals as unknown as { list: () => Promise<unknown[]> }).list = async () => [{ id: 9, tmux: 'ws-9', status: 'idle', claude: 'idle', pinned: 0 }];
    (terminals as unknown as { send: (id: number, t: string) => Promise<string> }).send = async (_x, t) => { typed.push(t); return 'sent'; };
    expect(await sessions.startIssue(id, { auto: true, followUp: 'ticket closed' })).toBe('sent');
    expect(typed).toEqual(['ticket closed']);
    const ago = (min: number) => Math.floor((Date.now() - min * 60_000) / 1000);
    (terminals as unknown as { list: () => Promise<unknown[]> }).list = async () => [
      { id: 1, tmux: 'ws-1', status: 'idle', claude: 'idle', activity_at: ago(30), pinned: 0 },
      { id: 2, tmux: 'ws-2', status: 'idle', claude: 'idle', activity_at: ago(90), pinned: 0 },
      { id: 3, tmux: 'ws-3', status: 'idle', claude: 'idle', activity_at: ago(2), pinned: 0 },
      { id: 4, tmux: 'ws-4', status: 'idle', claude: 'idle', activity_at: ago(500), pinned: 1 },
      { id: 5, tmux: 'ws-5', status: 'idle', claude: 'idle', activity_at: ago(600), pinned: 0, starred_at: 'x' }, // his pinned task: last (PM #30)
      { id: 6, tmux: 'ws-6', status: 'idle', claude: 'idle', activity_at: ago(700), pinned: 0, used_at: new Date().toISOString() }, // opened just now: last
    ];
    const stopped: number[] = [];
    (terminals as unknown as { stop: (id: number) => Promise<void> }).stop = async (x) => { stopped.push(x); };
    const killed: number[] = [];
    sessions.killLeftover = async (pid) => { killed.push(pid); };
    await sessions.relieve([{ pid: 77, command: 'node', cwd: '/w', mb: 1, session: { id: 9, name: 'n' } }]);
    expect(killed).toEqual([77]);
    expect(stopped).toEqual([2]);
  });

  it('a wrap-up that left the record ungraded gets one line asking to grade, at most 3 times, 20 min apart (2 Dec)', async () => {
    const { sessions, terminals, ctx, home } = await setup();
    (ctx as { dataDir: string }).dataDir = home; // issue folders live under the (fake) home
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30651', title: 'refund sync' })!;
    await sessions.startIssue(id);
    ctx.store.transition(id, 'done', 'Closed in Jira');
    ctx.store.setWrapup(id, { status: 'in_session', version: 1, error: null });
    const t0 = Date.now() + 11 * 60_000; // 11 min after the wrap-up
    const sent: string[] = [];
    (terminals as unknown as { send: (id: number, t: string) => Promise<string> }).send = async (_id, t) => { sent.push(t); return 'sent'; };
    (terminals as unknown as { get: () => Promise<unknown> }).get = async () => ({ claude: 'idle', status: 'idle' });
    const stops: number[] = [];
    (terminals as unknown as { stop: (id: number) => Promise<void> }).stop = async (tid) => { stops.push(tid); };
    let stage: 'recorded' | 'graded' = 'recorded';
    (sessions as unknown as { kwik: () => unknown }).kwik = () => ({ stage, label: 'INV-2026-12-01-016', verdict: 'NOT_AN_ISSUE', grade: null });
    expect(await sessions.retryGrades(Date.now())).toEqual([]); // too soon after the wrap-up
    expect(await sessions.retryGrades(t0)).toEqual([id]);
    expect(sent[0]).toContain('INV-2026-12-01-016');
    expect(await sessions.retryGrades(t0 + 5 * 60_000)).toEqual([]); // 20 min apart
    expect(await sessions.retryGrades(t0 + 21 * 60_000)).toEqual([id]);
    expect(await sessions.retryGrades(t0 + 42 * 60_000)).toEqual([id]);
    expect(await sessions.retryGrades(t0 + 63 * 60_000)).toEqual([]); // 3 tries
    // The first nudge types into the running session; the next two stop it first so the resume reconnects KwikScout.
    expect(stops).toHaveLength(2);
    stage = 'graded';
    ctx.store.setMeta(`gradeRetry:${id}`, null);
    expect(await sessions.retryGrades(t0 + 90 * 60_000)).toEqual([]); // graded: nothing to do
  });

  it('the grade nudge is held while KwikScout is unreachable, and goes once it answers (#71 #72)', async () => {
    const { setKwikscoutProbe } = await import('../server/kwikscout.ts');
    const { sessions, terminals, ctx, home } = await setup();
    (ctx as { dataDir: string }).dataDir = home;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30725', title: 't' })!;
    await sessions.startIssue(id);
    ctx.store.transition(id, 'done', 'posted');
    ctx.store.setWrapup(id, { status: 'in_session', version: 1, error: null });
    const sent: string[] = [];
    (terminals as unknown as { send: (id: number, t: string) => Promise<string> }).send = async (_id, t) => { sent.push(t); return 'sent'; };
    (terminals as unknown as { get: () => Promise<unknown> }).get = async () => ({ claude: 'idle' });
    (sessions as unknown as { kwik: () => unknown }).kwik = () => ({ stage: 'recorded', label: 'INV-2026-12-04-004', verdict: 'NOT_AN_ISSUE', grade: null });
    const t0 = Date.now() + 11 * 60_000;
    setKwikscoutProbe(async () => false);
    expect(await sessions.retryGrades(t0)).toEqual([]);
    expect(await sessions.retryGrades(t0 + 2 * 60 * 60_000)).toEqual([]);
    expect(sent).toEqual([]);
    expect(ctx.store.getMeta(`gradeRetry:${id}`)).toBeNull(); // holding doesn't use up a try
    setKwikscoutProbe(async () => true);
    expect(await sessions.retryGrades(t0 + 3 * 60 * 60_000)).toEqual([id]);
  });

  it('an issue session reports its fix PR: the issue waits on review, and closes (no dev wrap-up typed) when it merges', async () => {
    const { sessions, terminals, calls, ctx, home, setGhExec } = await setup(JSON.stringify({ title: 'fix', state: 'OPEN', statusCheckRollup: [] }));
    (ctx as { dataDir: string }).dataDir = home; // issue folders live under the (fake) home
    const id = ctx.store.insertIssue({ source: 'github', external_id: 'o/sec#7', title: 'Finding 7' })!;
    await sessions.startIssue(id);
    const out = await sessions.mcp({ type: 'issue', id }, 'report_prs', { prs: ['https://github.com/o/r/pull/9'] });
    expect(out).toContain('closes when the PR merges');
    expect(ctx.store.getIssue(id)).toMatchObject({ state: 'waiting', state_note: msg('issue.prOpen') });
    await new Promise((r) => setTimeout(r, 20)); // the open PR's first refresh changes nothing
    expect(ctx.store.getIssue(id)?.state).toBe('waiting');
    setGhExec(async () => ({ code: 0, stdout: JSON.stringify({ title: 'fix', state: 'MERGED', statusCheckRollup: [] }), stderr: '' }));
    await sessions.refreshPrs(sessions.issueRow(id)!.id);
    expect(ctx.store.getIssue(id)).toMatchObject({ state: 'done', state_note: msg('issue.prMerged') });
    expect(calls.some((c) => c[0] === 'set-buffer' && String(c[4]).includes('work is done — wrap up'))).toBe(false);
    expect(terminals.row(sessions.issueRow(id)!.id)!.done).toBe(1);
    setGhExec(null);
  });

  it('a re-check that proposes nothing new puts the issue back with its card (CHECKOUT-30638 stuck in investigating)', async () => {
    const { sessions, ctx, home } = await setup();
    (ctx as { dataDir: string }).dataDir = home;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30638', title: 'gift picker' })!;
    await sessions.startIssue(id);
    await sessions.mcp({ type: 'issue', id }, 'propose_reply', { ...GOOD_RESULT, recommended_action: 'reply_thread' });
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
    await sessions.startIssue(id); // Re-check
    expect(ctx.store.getIssue(id)!.state).toBe('investigating');
    expect(sessions.restoreAfterRecheck(id)).toBe(true); // the turn ended: "nothing changed"
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
    // a re-check that proposes again is left alone
    await sessions.startIssue(id);
    await sessions.mcp({ type: 'issue', id }, 'propose_reply', { ...GOOD_RESULT, recommended_action: 'reply_thread', summary: 'new' });
    expect(sessions.restoreAfterRecheck(id)).toBe(false);
    expect(ctx.store.getIssue(id)).toMatchObject({ state: 'ready', inv_version: 2 });
    // stuck from before (no remembered state): back to where its findings say
    ctx.store.transition(id, 'investigating', 'Claude is working in the session');
    await sessions.startIssue(id);
    expect(sessions.restoreAfterRecheck(id)).toBe(true);
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
  });

  it('a wait with a reply shows its card, also after a re-check from waiting (CHECKOUT-30638 card hidden)', async () => {
    const { sessions, ctx, home } = await setup();
    (ctx as { dataDir: string }).dataDir = home;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30638', title: 'gift picker' })!;
    await sessions.startIssue(id);
    const blocker = { kind: 'needs_you', detail: 'OK to build the fix?' };
    await sessions.mcp({ type: 'issue', id }, 'propose_reply', { ...GOOD_RESULT, recommended_action: 'wait', blocker });
    expect(ctx.store.getIssue(id)).toMatchObject({ state: 'ready', state_note: 'Blocked — needs you: OK to build the fix?' });
    ctx.store.transition(id, 'waiting', null); // parked by the old rule
    await sessions.startIssue(id);
    expect(sessions.restoreAfterRecheck(id)).toBe(true);
    expect(ctx.store.getIssue(id)!.state).toBe('ready');
  });

  it('a reply proposed with no KwikScout record says to record it; a recorded one does not (CHECKOUT-30604/30661)', async () => {
    const { sessions, ctx, home } = await setup();
    (ctx as { dataDir: string }).dataDir = home;
    const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-30661', title: 'auto-cancel' })!;
    await sessions.startIssue(id);
    let stage = 'none';
    (sessions as unknown as { kwik: () => unknown }).kwik = () => ({ stage, label: null, verdict: null, grade: null });
    const out = await sessions.mcp({ type: 'issue', id }, 'propose_reply', { ...GOOD_RESULT, recommended_action: 'reply_thread' });
    expect(String(out)).toMatch(/approval card.*No KwikScout investigation is recorded/);
    expect(ctx.store.getIssue(id)!.state).toBe('ready'); // shown anyway
    stage = 'recorded';
    const again = await sessions.mcp({ type: 'issue', id }, 'propose_reply', { ...GOOD_RESULT, recommended_action: 'reply_thread', summary: 'v2' });
    expect(String(again)).not.toMatch(/KwikScout/);
  });

  it('reads gh pr view JSON into state, checks and review', async () => {
    const { parsePrJson } = await import('../server/sessions/prs.ts');
    const p = parsePrJson('u', JSON.stringify({ title: 't', state: 'OPEN', reviewDecision: 'CHANGES_REQUESTED',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }, { state: 'SUCCESS' }] }));
    expect(p).toMatchObject({ state: 'OPEN', review: 'CHANGES_REQUESTED', checks: { pass: 2, fail: 1, pending: 1 } });
  });

  it('your own latest review counts only while no commit came after it (Reviews: "Reviewed by you", 21 Dec)', async () => {
    const { parsePrJson } = await import('../server/sessions/prs.ts');
    const pr = (at: string) => JSON.stringify({ state: 'OPEN', commits: [{ committedDate: '2026-12-17T10:00:00Z' }, { committedDate: at }],
      latestReviews: [{ author: { login: 'bot' }, state: 'COMMENTED', submittedAt: '2026-12-18T09:00:00Z' }, { author: { login: 'me' }, state: 'APPROVED', submittedAt: '2026-12-18T05:00:00Z' }] });
    expect(parsePrJson('u', pr('2026-12-18T04:00:00Z'), undefined, 'me').you).toBe('APPROVED');
    expect(parsePrJson('u', pr('2026-12-19T04:00:00Z'), undefined, 'me').you).toBeNull(); // the dev pushed since
    expect(parsePrJson('u', pr('2026-12-18T04:00:00Z'), undefined, 'bot').you).toBeNull(); // a comment isn't a finished review
  });
});
