import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { isClaudeProgram, Terminals, terminalsConfig, validateCwd, type TerminalsConfig } from '../server/terminals/service.ts';
import {
  attachArgs, commandArgv, isAbsent, lastMeaningfulLine, newSessionArgs, oneLine, parsePanes, sessionName, sessionTarget,
  setTmuxExec, slugify, uniqueSlug, validateName, type ExecResult,
} from '../server/terminals/tmux.ts';
import { projectDirName, setProjectsRoot } from '../server/sessions/transcript.ts';
import { tmpCtx } from './helpers.ts';

type Handler = (args: string[]) => Partial<ExecResult> | void;
/** Records every tmux argv; `handler` decides the result (default: success, empty output). */
function fakeTmux(handler: Handler = () => {}) {
  const calls: string[][] = [];
  setTmuxExec(async (_bin, args) => {
    calls.push(args);
    return { code: 0, stdout: '', stderr: '', ...(handler(args) ?? {}) };
  });
  return calls;
}

const pane = (slug: string, activity: number, dead = 0, cmd = 'claude', attached = 0) => `ws-${slug}\t${activity}\t${dead}\t${cmd}\t${attached}`;
const nowSec = () => Math.floor(Date.now() / 1000);

function service(over: Partial<TerminalsConfig> = {}) {
  const ctx = tmpCtx();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oncall-term-'));
  const cfg = { ...terminalsConfig({}), tmuxBin: '/fake/tmux', repoRoots: [], ...over, consoleDev: { ...terminalsConfig({}).consoleDev, cwd: home, ...(over.consoleDev ?? {}) } };
  return { ctx, home, t: new Terminals(ctx.store.db, cfg, () => {}, home) };
}

describe('slugs and validation', () => {
  it('slugifies names into tmux-safe slugs', () => {
    expect(slugify('BXGY side cart')).toBe('bxgy-side-cart');
    expect(slugify('  Fix: core-api / PR #1602!! ')).toBe('fix-core-api-pr-1602');
    expect(slugify('Ünïcödé ✨')).toBe('unicode');
    expect(slugify('$(rm -rf ~); `id`')).toBe('rm-rf-id');
    expect(slugify('a'.repeat(80))).toHaveLength(40);
    expect(slugify('!!!')).toBe('');
  });

  it('rejects empty, control-only and over-long names', () => {
    expect(() => validateName('')).toThrow(/required/);
    expect(() => validateName('\u0000\n\t')).toThrow(/required/);
    expect(() => validateName('🙂🙂')).toThrow(/letter or digit/);
    expect(() => validateName('x'.repeat(61))).toThrow(/too long/);
    expect(validateName('  Oncall\nscratch ')).toBe('Oncallscratch');
  });

  it('picks a free slug and never the reserved console-dev one', () => {
    expect(uniqueSlug('scratch', new Set())).toBe('scratch');
    expect(uniqueSlug('scratch', new Set(['scratch', 'scratch-2']))).toBe('scratch-3');
    expect(uniqueSlug('Console dev', new Set())).toBe('console-dev-2');
  });

  it('builds exact-match tmux names and refuses anything that is not a slug', () => {
    expect(sessionName('bxgy')).toBe('ws-bxgy');
    expect(sessionTarget('bxgy')).toBe('=ws-bxgy');
    expect(() => sessionName('a;b')).toThrow();
    expect(() => sessionName('A')).toThrow();
    expect(() => sessionName('-x')).toThrow();
    expect(() => sessionName('../x')).toThrow();
  });

  it('accepts only existing folders inside home', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oncall-home-'));
    fs.mkdirSync(path.join(home, 'repo'));
    fs.writeFileSync(path.join(home, 'file.txt'), 'x');
    expect(validateCwd(path.join(home, 'repo'), home)).toBe(fs.realpathSync(path.join(home, 'repo')));
    expect(validateCwd('~/repo', home)).toBe(fs.realpathSync(path.join(home, 'repo')));
    expect(() => validateCwd('repo', home)).toThrow(/absolute/);
    expect(() => validateCwd(path.join(home, 'nope'), home)).toThrow(/not found/);
    expect(() => validateCwd(path.join(home, 'file.txt'), home)).toThrow(/not a folder/);
    expect(() => validateCwd('/etc', home)).toThrow(/inside your home/);
    fs.symlinkSync('/etc', path.join(home, 'escape'));
    expect(() => validateCwd(path.join(home, 'escape'), home)).toThrow(/inside your home/);
  });
});

describe('command builders', () => {
  it('runs claude through an interactive login shell, exec’d so the pane process is claude', () => {
    expect(commandArgv('claude-bypass', '/bin/zsh')).toEqual(['/bin/zsh', '-lic', 'exec claude --dangerously-skip-permissions']);
    expect(commandArgv('claude', '/bin/zsh')).toEqual(['/bin/zsh', '-lic', 'exec claude']);
    expect(commandArgv('shell', '/bin/bash')).toEqual(['/bin/bash', '-l']);
    expect(() => commandArgv('rm -rf /' as never, '/bin/zsh')).toThrow(/unknown command/);
  });

  it('creates the session and its options in one tmux call with exact targets', () => {
    const args = newSessionArgs('bxgy', '/Users/me/repo', 'shell', '/bin/zsh');
    expect(args.slice(0, 12)).toEqual(['new-session', '-d', '-s', 'ws-bxgy', '-x', '200', '-y', '50', '-c', '/Users/me/repo', '/bin/zsh', '-l']);
    const chained = args.join(' ');
    expect(chained).toContain('; set-option -t =ws-bxgy: status off');
    expect(chained).toContain('; set-option -t =ws-bxgy: mouse on');
    expect(chained).toContain('; set-option -w -t =ws-bxgy: remain-on-exit on');
    expect(chained).toContain('; set-option -s copy-command pbcopy'); // drag-copy reaches the Mac clipboard in any terminal
    // The folder is one argv element even with spaces or shell characters in it.
    expect(newSessionArgs('x', '/Users/me/a b;$(id)', 'shell', '/bin/zsh')[9]).toBe('/Users/me/a b;$(id)');
  });

  it('attaches with UTF-8 forced and an exact target', () => {
    expect(attachArgs('bxgy')).toEqual(['-u', 'attach-session', '-t', '=ws-bxgy']);
  });
});

describe('tmux output parsing', () => {
  it('parses list-panes into ws-* sessions only, first pane wins', () => {
    const out = [pane('a', 100, 0, 'claude', 1), pane('a', 50, 1, 'zsh'), 'main\t100\t0\tzsh\t1', pane('b', 200, 1, 'zsh'), '', 'garbage'].join('\n');
    const m = parsePanes(out);
    expect([...m.keys()]).toEqual(['ws-a', 'ws-b']);
    expect(m.get('ws-a')).toEqual({ session: 'ws-a', activity: 100, dead: false, command: 'claude', attached: 1 });
    expect(m.get('ws-b')?.dead).toBe(true);
  });

  it('treats "no server" and "can’t find session" as absent', () => {
    expect(isAbsent({ code: 1, stdout: '', stderr: 'no server running on /private/tmp/tmux-503/default' })).toBe(true);
    expect(isAbsent({ code: 1, stdout: '', stderr: "can't find session: ws-x" })).toBe(true);
    expect(isAbsent({ code: 1, stdout: '', stderr: 'permission denied' })).toBe(false);
  });

  it('picks the last line with content, skipping box chrome and Claude Code hints', () => {
    const cap = ['⏺ Bash(npm test)', '  ⎿  24 passed (1.8s)', '', '╭──────────╮', '│ >        │', '╰──────────╯', '  ⏵⏵ bypass permissions on (shift+tab to cycle)', '', ''].join('\n');
    expect(lastMeaningfulLine(cap)).toBe('⎿ 24 passed (1.8s)');
    expect(lastMeaningfulLine('me@mac ~ % ls\nREADME.md  src\nme@mac ~ % \n')).toBe('me@mac ~ %');
    expect(lastMeaningfulLine('\n\n')).toBe('');
  });

  it('has-session uses the exact target and maps exit codes', async () => {
    const { t } = service();
    const calls = fakeTmux((a) => (a[0] === 'has-session' ? { code: a[2] === '=ws-up' ? 0 : 1, stderr: a[2] === '=ws-up' ? '' : "can't find session" } : {}));
    expect(await t.tmux.hasSession('up')).toBe(true);
    expect(await t.tmux.hasSession('down')).toBe(false);
    expect(calls).toEqual([['has-session', '-t', '=ws-up'], ['has-session', '-t', '=ws-down']]);
  });
});

describe('Terminals service (tmux mocked)', () => {
  it('creates a session with a unique slug and lists live status + last line', async () => {
    const { t, home } = service();
    const live = new Map<string, string>();
    const calls = fakeTmux((a) => {
      if (a[0] === 'new-session') live.set(a[3], pane(a[3].slice(3), nowSec()));
      if (a[0] === 'list-panes') return { stdout: [...live.values()].join('\n') };
      if (a[0] === 'capture-pane') return { stdout: 'hello\n> \n' };
    });
    const a = await t.start({ name: 'Scratch', cwd: home, command: 'shell' });
    const b = await t.start({ name: 'scratch', cwd: home, command: 'claude-bypass' });
    expect([a.slug, b.slug]).toEqual(['scratch', 'scratch-2']);
    expect(a).toMatchObject({ tmux: 'ws-scratch', attach: 'tmux attach -t ws-scratch', status: 'running', last_line: 'hello', cwd: fs.realpathSync(home) });
    const created = calls.filter((c) => c[0] === 'new-session');
    expect(created[1].find((x) => x.startsWith('exec claude'))).toMatch(/^exec claude --dangerously-skip-permissions --session-id [0-9a-f-]{36}$/);
  });

  it('concurrent list() calls share one tmux run (PM #28)', async () => {
    const { t, ctx, home } = service();
    ctx.store.db.prepare("INSERT INTO terminals (slug, name, cwd, command, created_at, updated_at) VALUES ('a', 'a', ?, 'shell', 'x', 'x')").run(home);
    const calls = fakeTmux((a) => (a[0] === 'list-panes' ? { stdout: pane('a', nowSec()) } : {}));
    const [x, y, z] = await Promise.all([t.list(), t.list(), t.list()]);
    expect(calls.filter((c) => c[0] === 'list-panes')).toHaveLength(1);
    expect(x).toBe(y); expect(y).toBe(z);
  });

  it('reports running / idle / exited / stopped', async () => {
    const { t, ctx, home } = service();
    const ins = (slug: string) => ctx.store.db.prepare("INSERT INTO terminals (slug, name, cwd, command, created_at, updated_at) VALUES (?, ?, ?, 'shell', 'x', 'x')").run(slug, slug, home);
    ['run', 'idle', 'dead', 'gone'].forEach(ins);
    fakeTmux((a) => (a[0] === 'list-panes'
      ? { stdout: [pane('run', nowSec() - 5), pane('idle', nowSec() - 600), pane('dead', nowSec(), 1, 'zsh')].join('\n') }
      : {}));
    const by = Object.fromEntries((await t.list(true)).map((v) => [v.slug, v.status]));
    expect(by).toEqual({ run: 'running', idle: 'idle', dead: 'exited', gone: 'stopped' });
  });

  it('a Claude session carries its context size against the fresh-start mark; a shell and a session without a transcript carry none', async () => {
    const { t, ctx, home } = service({ freshAtTokens: 700_000 });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oncall-proj-'));
    setProjectsRoot(root); // setup.ts puts the test root back before the next test
    const sid = '11111111-2222-3333-4444-555555555555';
    const ins = (slug: string, command: string, session: string | null) => ctx.store.db.prepare("INSERT INTO terminals (slug, name, cwd, command, claude_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'x', 'x')").run(slug, slug, home, command, session);
    ins('big', 'claude-bypass', sid); ins('sh', 'shell', null); ins('new', 'claude-bypass', '99999999-2222-3333-4444-555555555555');
    const file = path.join(root, projectDirName(home), `${sid}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const turn = (n: number) => JSON.stringify({ message: { usage: { input_tokens: 2, cache_read_input_tokens: n, cache_creation_input_tokens: 98 } } }) + '\n';
    fs.writeFileSync(file, turn(90_000));
    fakeTmux();
    const ctxOf = async () => Object.fromEntries((await t.list(true)).map((v) => [v.slug, v.context]));
    expect(await ctxOf()).toEqual({ big: { tokens: 90_100, window: 1_000_000, freshAt: 700_000 }, sh: null, new: null });
    fs.appendFileSync(file, turn(120_000));
    expect((await ctxOf()).big).toEqual({ tokens: 120_100, window: 1_000_000, freshAt: 700_000 });
  });

  it('the fresh-start mark comes from sessions.autoFreshTokens', () => {
    expect(terminalsConfig({ sessions: { autoFreshTokens: 200_000 } }).freshAtTokens).toBe(200_000);
    expect(terminalsConfig({}).freshAtTokens).toBe(700_000);
  });

  it('a missing tmux server means every terminal is stopped, not an error', async () => {
    const { t, ctx, home } = service();
    ctx.store.db.prepare("INSERT INTO terminals (slug, name, cwd, command, created_at, updated_at) VALUES ('a', 'a', ?, 'shell', 'x', 'x')").run(home);
    fakeTmux(() => ({ code: 1, stderr: 'no server running on /tmp/tmux-1/default' }));
    expect((await t.list(true))[0].status).toBe('stopped');
  });

  it('restart kills then recreates with the same folder and command; stop kills; remove needs it stopped', async () => {
    const { t, home } = service();
    let alive = false;
    const calls = fakeTmux((a) => {
      if (a[0] === 'new-session') alive = true;
      if (a[0] === 'kill-session') alive = false;
      if (a[0] === 'has-session') return { code: alive ? 0 : 1 };
      if (a[0] === 'list-panes') return { stdout: alive ? pane('w', nowSec()) : '' };
    });
    const v = await t.start({ name: 'w', cwd: home, command: 'claude' });
    calls.length = 0;
    await t.restart(v.id);
    expect(calls.map((c) => c[0]).filter((c) => c !== 'list-panes' && c !== 'capture-pane')).toEqual(['kill-session', 'new-session']);
    expect(calls.find((c) => c[0] === 'kill-session')).toEqual(['kill-session', '-t', '=ws-w']);
    expect(calls.find((c) => c[0] === 'new-session')!.find((x) => x.startsWith('exec claude'))).toMatch(/^exec claude --session-id /);
    await expect(t.remove(v.id)).rejects.toThrow(/stop the session/);
    expect((await t.stop(v.id)).status).toBe('stopped');
    await t.remove(v.id);
    expect(t.row(v.id)).toBeNull();
  });

  it('delete (stop: true) kills a live session then forgets it; issue sessions can’t be deleted', async () => {
    const { t, home } = service();
    let alive = false;
    const calls = fakeTmux((a) => {
      if (a[0] === 'new-session') alive = true;
      if (a[0] === 'kill-session') alive = false;
      if (a[0] === 'has-session') return { code: alive ? 0 : 1 };
      if (a[0] === 'list-panes') return { stdout: alive ? pane('d', nowSec()) : '' };
    });
    const v = await t.start({ name: 'd', cwd: home, command: 'claude' });
    await t.remove(v.id, { stop: true });
    expect(calls.find((c) => c[0] === 'kill-session')).toEqual(['kill-session', '-t', '=ws-d']);
    expect(t.row(v.id)).toBeNull();
    const owned = await t.start({ name: 'i', cwd: home, command: 'claude', owner: { type: 'issue', id: 7 } });
    await expect(t.remove(owned.id, { stop: true })).rejects.toThrow(/issue’s session/);
    expect(t.row(owned.id)).not.toBeNull();
  });

  it('auto-creates the pinned Console dev terminal only when missing, and it can’t be removed', async () => {
    const { t } = service();
    let alive = false;
    const calls = fakeTmux((a) => {
      if (a[0] === 'has-session') return { code: alive ? 0 : 1 };
      if (a[0] === 'new-session') alive = true;
    });
    expect(await t.ensureConsoleDev()).toBe('started');
    expect(await t.ensureConsoleDev()).toBe('running');
    expect(calls.filter((c) => c[0] === 'new-session')).toHaveLength(1);
    const ns = calls.find((c) => c[0] === 'new-session')!;
    expect(ns.slice(0, 4)).toEqual(['new-session', '-d', '-s', 'ws-console-dev']);
    expect(ns.find((x) => x.startsWith('exec claude'))).toMatch(/^exec claude --dangerously-skip-permissions --session-id /);
    const row = t.rowBySlug('console-dev')!;
    expect(row.pinned).toBe(1);
    await expect(t.remove(row.id)).rejects.toThrow(/built in/);
  });

  it('the built-in terminal is called Maintainer, and an existing row takes the configured name', async () => {
    const { t } = service({ consoleDev: { autoStart: false } as TerminalsConfig['consoleDev'] });
    fakeTmux();
    await t.ensureConsoleDev();
    expect(t.rowBySlug('console-dev')!.name).toBe('Maintainer');
    (t as unknown as { db: { prepare: (q: string) => { run: () => void } } }).db.prepare("UPDATE terminals SET name = 'Console dev' WHERE slug = 'console-dev'").run();
    await t.ensureConsoleDev();
    expect(t.rowBySlug('console-dev')!.name).toBe('Maintainer');
  });

  it('autoStart off keeps the row but never starts tmux', async () => {
    const { t } = service({ consoleDev: { autoStart: false } as TerminalsConfig['consoleDev'] });
    const calls = fakeTmux();
    expect(await t.ensureConsoleDev()).toBe('skipped');
    expect(calls).toEqual([]);
    expect(t.rowBySlug('console-dev')).not.toBeNull();
  });

  it('rejects bad input before touching tmux', async () => {
    const { t, home } = service();
    const calls = fakeTmux();
    await expect(t.start({ name: '', cwd: home, command: 'shell' })).rejects.toThrow(/name/);
    await expect(t.start({ name: 'x', cwd: '/etc', command: 'shell' })).rejects.toThrow(/home/);
    await expect(t.start({ name: 'x', cwd: home, command: 'bash -c evil' })).rejects.toThrow(/command must be/);
    expect(calls).toEqual([]);
  });
});

describe('send-keys into the Console dev terminal', () => {
  const hostile = 'Fix #1\n; rm -rf ~ $(id) `whoami` \u001b[31m\r\u0003\u0004 -t other Enter C-c';

  it('types one literal argv element after --, then Enter as a separate call', async () => {
    const { t } = service();
    const calls = fakeTmux((a) => (a[0] === 'list-panes' ? { stdout: pane('console-dev', nowSec(), 0, 'claude') } : {}));
    await t.sendToConsoleDev(hostile);
    const sends = calls.filter((c) => c[0] === 'send-keys');
    expect(sends).toHaveLength(2);
    const [typed, enter] = sends;
    expect(typed.slice(0, 5)).toEqual(['send-keys', '-t', '=ws-console-dev:', '-l', '--']);
    expect(typed).toHaveLength(6);
    const text = typed[5];
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(text).toBe('Fix #1 ; rm -rf ~ $(id) `whoami` [31m -t other Enter C-c');
    expect(enter).toEqual(['send-keys', '-t', '=ws-console-dev:', 'Enter']);
  });

  it('refuses when the session is missing, dead, or not running claude (typing into a shell would run it)', async () => {
    const { t } = service();
    let stdout = '';
    const calls = fakeTmux((a) => (a[0] === 'list-panes' ? { stdout } : {}));
    await expect(t.sendToConsoleDev('x')).rejects.toThrow(/isn’t running/);
    stdout = pane('console-dev', nowSec(), 1, 'zsh');
    await expect(t.sendToConsoleDev('x')).rejects.toThrow(/exited/);
    stdout = pane('console-dev', nowSec(), 0, 'zsh');
    await expect(t.sendToConsoleDev('x')).rejects.toThrow(/not Claude/);
    stdout = pane('console-dev', nowSec(), 0, 'node');
    await expect(t.sendToConsoleDev('x')).rejects.toThrow(/not Claude/);
    stdout = pane('console-dev', nowSec(), 0, 'claude');
    await expect(t.sendToConsoleDev('\n\u0007\n')).rejects.toThrow(/empty/);
    expect(calls.some((c) => c[0] === 'send-keys')).toBe(false);
  });

  it('recognises Claude Code by its version-number process name (e.g. 2.1.332)', async () => {
    const { t } = service();
    for (const cmd of ['2.1.332', 'claude', '10.0.1']) {
      const calls = fakeTmux((a) => (a[0] === 'list-panes' ? { stdout: pane('console-dev', nowSec(), 0, cmd) } : {}));
      await t.sendToConsoleDev('Fix #1');
      expect(calls.filter((c) => c[0] === 'send-keys')).toHaveLength(2);
    }
    expect(isClaudeProgram('2.1')).toBe(false);
    expect(isClaudeProgram('zsh')).toBe(false);
  });

  it('oneLine strips newlines, ESC, DEL, C1 and line separators', () => {
    expect(oneLine('a\nb\r\nc\u001b[2Jd\u007fe\u0085f\u2028g')).toBe('a b c [2Jd e f g');
  });
});

describe('terminal routes', () => {
  it('validate ids and map errors to status codes', async () => {
    const ctx = tmpCtx();
    const { registerTerminals } = await import('../server/terminals/routes.ts');
    fakeTmux((a) => (a[0] === 'has-session' ? { code: 1 } : {}));
    const app = Fastify();
    const t = registerTerminals(app, { ...ctx, config: { ...ctx.config, terminals: { consoleDev: { autoStart: false } } } as never }, { token: 't', allowedHosts: [], distDir: null });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    expect((await fetch(`${base}/api/terminals/abc`)).status).toBe(400);
    expect((await fetch(`${base}/api/terminals/999`)).status).toBe(404);
    const list = await (await fetch(`${base}/api/terminals`)).json() as { slug: string }[];
    expect(list.map((v) => v.slug)).toEqual(['console-dev']);
    expect(t.rowBySlug('console-dev')?.pinned).toBe(1);
    await app.close();
  });
});
