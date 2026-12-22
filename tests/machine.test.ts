import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ancestry, appOf, parseDf, events, groupApps, leftovers, Machine, orphans, parseLsofCwd, parseMemoryPressure, parsePs, parseSysctl, processKind, sustained, type Sample } from '../server/machine.ts';

const SYS = '2\ntotal = 13312.00M  used = 12439.81M  free = 872.19M  (encrypted)\n{ sec = 1796118834, usec = 5 } Tue\n{ sec = 1796847167, usec = 1 } Thu\n';
const PS = [
  '  100     1   501 2097152 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '  101   100   501 2097152 /Applications/Google Chrome.app/Contents/Frameworks/Helper (Renderer).app/Contents/MacOS/Helper (Renderer)',
  '  200     1   501  102400 node',
  '  201     1   501  102400 /usr/libexec/trustd',
  '  202     1   501   10240 /opt/homebrew/bin/tmux',
  '  300   290   501  512000 claude',
].join('\n');

describe('machine parsing', () => {
  it('reads pressure, swap, boot and wake from one sysctl call', () => {
    expect(parseSysctl(SYS)).toEqual({ level: 'yellow', swap_mb: 12440, swap_total_mb: 13312, boot: 1796118834, wake: 1796847167 });
    expect(parseSysctl('4\n').level).toBe('red');
    expect(parseSysctl('1\n').level).toBe('green');
  });
  it('groups processes by their outermost app', () => {
    expect(appOf('/Applications/Google Chrome.app/Contents/Frameworks/X.app/Contents/MacOS/X')).toBe('Google Chrome');
    expect(groupApps(parsePs(PS))[0]).toEqual({ name: 'Google Chrome', mb: 4096, pids: 2 });
  });
  it('finds leftovers: orphans in a stopped session folder, not in a live one', () => {
    const cands = orphans(parsePs(PS), 501);
    expect(cands.map((p) => p.pid)).toEqual([200]);
    const cwds = parseLsofCwd('p200\nfcwd\nn/w/issues/9/app\n');
    expect(leftovers(cands, cwds, [{ id: 9, name: 'task nine', cwd: '/w/issues/9', live: false }])).toEqual([
      { pid: 200, command: 'node', cwd: '/w/issues/9/app', mb: 100, session: { id: 9, name: 'task nine' } }]);
    expect(leftovers(cands, cwds, [{ id: 9, name: 'a', cwd: '/w/issues/9', live: false }, { id: 10, name: 'b', cwd: '/w/issues/9', live: true }])).toEqual([]);
    expect(leftovers(cands, cwds, [{ id: 3, name: 'c', cwd: '/elsewhere', live: false }])).toEqual([]);
  });

  it('reads free and total disk from df -k (10 Dec: 1.9 GB free)', () => {
    expect(parseDf('Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on\n/dev/disk3s5 239362496 186480000 1992294 99% 4.7M 19M 19% /System/Volumes/Data\n'))
      .toEqual({ total: 228.3, free: 1.9 });
    expect(parseDf('')).toEqual({ total: null, free: null });
  });

  it("the server's own parents are never leftovers: npm start (ppid 1) killed Workstation on 10 Dec", () => {
    const procs = parsePs(['  400     1   501  51200 npm start', '  401   400   501 307200 node', '  402     1   501  51200 node'].join('\n'));
    expect([...ancestry(procs, 401)].sort()).toEqual([400, 401]);
    expect(orphans(procs, 501).filter((p) => !ancestry(procs, 401).has(p.pid)).map((p) => p.pid)).toEqual([402]);
  });
});

const s = (at: string, o: Partial<Sample> = {}): Sample => ({ at, pid: 1, boot: 10, wake: 0, level: 'green', used_pct: 50, swap_mb: 0, swap_total_mb: 0, ws_mb: 0, sessions: 0, top: [], ...o });

describe('freeze recorder', () => {
  it('a long gap in one server run without a wake is a freeze; a sleep or a server restart is not', () => {
    const a = s('2026-12-10T10:00:00.000Z');
    const b = s('2026-12-10T10:05:00.000Z');
    expect(events([a, b]).map((e) => e.kind)).toEqual(['freeze']);
    expect(events([a, s(b.at, { wake: Date.parse('2026-12-10T10:04:00Z') / 1000 })])).toEqual([]);
    expect(events([a, s(b.at, { pid: 2 })])).toEqual([]);
    expect(events([a, s(b.at, { boot: 99 })]).map((e) => e.kind)).toEqual(['restart']);
    expect(events([a, s('2026-12-10T10:00:30.000Z', { level: 'red' })]).map((e) => e.kind)).toEqual(['red']);
  });
});

describe('sustained pressure (PM #16)', () => {
  it('red at once; yellow only after 4 samples with swap growing', () => {
    const y = (n: number, swap: number) => s(`2026-12-10T10:0${n}:00.000Z`, { level: 'yellow', swap_mb: swap });
    expect(sustained([s('a', { level: 'red' })])).toBe(true);
    expect(sustained([y(1, 100), y(2, 200), y(3, 300)])).toBe(false); // not long enough
    expect(sustained([y(1, 100), y(2, 200), y(3, 300), y(4, 400)])).toBe(true);
    expect(sustained([y(1, 400), y(2, 400), y(3, 400), y(4, 400)])).toBe(false); // steady swap: no stop
    expect(sustained([s('g'), y(2, 200), y(3, 300), y(4, 400)])).toBe(false);
  });
});

describe('Machine', () => {
  it('samples, runs relief above green, and only kills or quits what it listed', async () => {
    const m = new Machine(new DatabaseSync(':memory:'), 10);
    m.uid = 501;
    const calls: string[][] = [];
    m.exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'sysctl') return args.includes('hw.memsize') ? '17179869184\n' : SYS;
      if (cmd === 'ps') return PS;
      if (cmd === 'lsof') return 'p200\nn/w/issues/9\n';
      if (cmd === 'memory_pressure') return 'System-wide memory free percentage: 28%\n';
      if (cmd === 'df') return 'Filesystem 1024-blocks Used Available\n/dev/disk3s5 239362496 186480000 1992294 99% /System/Volumes/Data\n';
      return '';
    };
    m.sessionDirs = async () => [{ id: 9, name: 'nine', cwd: '/w/issues/9', live: false }];
    const relieved: [number[], boolean][] = [];
    m.onYellow = async (l, stop) => { relieved.push([l.map((x) => x.pid), stop]); return stop ? 'nine' : null; };
    const st = await m.status();
    expect(st.sample?.level).toBe('yellow');
    expect(st.mem_gb).toBe(16);
    expect(st.sample?.used_pct).toBe(72);
    expect(st.apps.map((a) => a.name)).toEqual(['Google Chrome']);
    expect(st.flags[0].text).toMatch(/Memory pressure yellow/);
    expect(st.flags.find((f) => f.key === 'disk')?.text).toBe('Disk nearly full: 1.9 GB free of 228.3 GB');
    expect(relieved).toEqual([[[200], false]]); // one yellow sample: leftovers go, no session stops
    expect(st.stops).toEqual([]);
    for (let i = 1; i <= 3; i++) await m.sample(new Date(Date.parse(st.sample!.at) + i * 30_000)); // same swap: not growing
    expect(relieved.every(([, stop]) => !stop)).toBe(true);
    await expect(m.kill(201)).rejects.toThrow(/not a leftover/);
    await m.kill(200);
    expect(calls.at(-1)).toEqual(['kill', '-TERM', '200']);
    await expect(m.quit('node')).rejects.toThrow();
    m.quitWaitMs = 0;
    await expect(m.quit('Google Chrome')).rejects.toThrow(/Google Chrome is still open/); // ps still lists it: asking about unsaved work (#104)
    expect(calls.findLast((c) => c[0] === 'osascript')).toEqual(['osascript', '-e', 'quit app "Google Chrome"']);
    const run = m.exec;
    m.exec = async (cmd, args) => (cmd === 'ps' ? PS.split('\n').filter((l) => !l.includes('Contents/MacOS/Google Chrome')).join('\n') : run(cmd, args));
    await m.quit('Google Chrome'); // main process gone (its helpers may linger): done
    m.exec = async (cmd, args) => (cmd === 'sysctl' && !args.includes('hw.memsize') ? SYS.replace(/^2/, '4') : cmd === 'ps' ? PS : ''); // red
    await m.sample(new Date(Date.parse(st.sample!.at) + 120_000));
    expect((await m.status()).stops.map((x) => [x.session, x.level])).toEqual([['nine', 'red']]);
  });

  it('lists what can be cleared on a low disk and deletes only a listed item', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-disk-'));
    const mk = (p: string) => { fs.mkdirSync(path.join(home, p), { recursive: true }); return path.join(home, p); };
    mk('.npm/_cacache/x'); mk('Library/Caches/com.microsoft.VSCode.ShipIt'); mk('Library/Caches/Google');
    const oldRepo = mk('repos/old'), newRepo = mk('repos/new');
    for (const r of [oldRepo, newRepo]) { mk(path.relative(home, r) + '/node_modules/a'); mk(path.relative(home, r) + '/.git'); fs.writeFileSync(path.join(r, '.git/index'), ''); }
    const t = (Date.now() - 40 * 86_400_000) / 1000;
    fs.utimesSync(path.join(oldRepo, '.git/index'), t, t);
    const m = new Machine(new DatabaseSync(':memory:'), 10);
    m.home = home; m.repoRoots = [path.join(home, 'repos')];
    m.exec = async (cmd, args) => (cmd === 'du' ? args.slice(1).map((a) => `2097152\t${a}`).join('\n') : '');
    await m.scanDisk();
    const st = await (async () => { m.exec = async (cmd, args) => (cmd === 'df' ? 'F\n/dev/x 239362496 1 1992294 99% /System/Volumes/Data\n' : cmd === 'du' ? args.slice(1).map((a) => `2097152\t${a}`).join('\n') : ''); return m.status(); })();
    expect(st.disk_items?.map((d) => [d.key, d.gb])).toEqual([['node_modules', 2], ['npm', 2], ['updaters', 2]]);
    expect(st.disk_items?.[0].detail).toMatch(/^old ·/); // the repo used 10 days ago keeps its node_modules
    await expect(m.clean('chrome')).rejects.toThrow(/not in the disk list/);
    const [first, second] = await Promise.allSettled([m.clean('node_modules'), m.clean('node_modules')]); // a double click runs it once
    expect(first).toEqual({ status: 'fulfilled', value: 2 });
    expect(second.status).toBe('rejected');
    expect(fs.existsSync(path.join(oldRepo, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(newRepo, 'node_modules'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'Library/Caches/Google'))).toBe(true);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('stay awake with the lid closed', () => {
  it('reads SleepDisabled from pmset, toggles it through the macOS password prompt, and remembers since when', async () => {
    const m = new Machine(new DatabaseSync(':memory:'), 10);
    let on = false;
    const calls: string[][] = [];
    m.exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'pmset') return ` standby 1\n${on ? ' SleepDisabled\t\t1\n' : ''} sleep 1\n`;
      if (cmd === 'osascript') { if (args[1].includes('disablesleep 9')) throw new Error('x'); on = args[1].includes('disablesleep 1'); return ''; }
      if (cmd === 'sysctl') return args.includes('hw.memsize') ? '17179869184\n' : SYS;
      if (cmd === 'ps') return PS;
      return '';
    };
    await m.sample();
    expect(m.awake).toEqual({ on: false, since: null });
    expect(await m.setAwake(true)).toMatchObject({ on: true, since: expect.any(String) });
    expect(calls.find((c) => c[0] === 'osascript')).toEqual(['osascript', '-e', 'do shell script "/usr/bin/pmset -a disablesleep 1" with administrator privileges']);
    const since = m.awake.since;
    await m.sample();
    expect(m.awake).toEqual({ on: true, since });
    m.exec = async () => { const e = new Error('execution error: User canceled. (-128)'); throw e; };
    await expect(m.setAwake(false)).rejects.toThrow(/cancelled/i);
    on = false; // turned off outside Workstation
    m.exec = async (cmd, args) => (cmd === 'pmset' ? ' sleep 1\n' : cmd === 'sysctl' ? (args.includes('hw.memsize') ? '1\n' : SYS) : cmd === 'ps' ? PS : '');
    await m.sample();
    expect(m.awake).toEqual({ on: false, since: null });
  });
});

describe('process kinds and memory pressure', () => {
  it('classifies claude by name or version number, and tmux', () => {
    expect(processKind('claude', 'claude')).toBe('claude');
    expect(processKind('2.1.332', '/x/versions/2.1.332')).toBe('claude');
    expect(processKind('/Users/someone/', '/Users/someone/.local/bin/claude')).toBe('claude');
    expect(processKind('/opt/homebrew/bi', '/opt/homebrew/bin/tmux')).toBe('tmux');
    expect(processKind('zsh', '/bin/zsh')).toBeNull();
    expect(processKind('claude-helper', 'claude-helper')).toBeNull();
  });

  it('reads system memory from memory_pressure', () => {
    expect(parseMemoryPressure('The system has 17179869184 (1048576 pages)\nSystem-wide memory free percentage: 67%\n')).toBe(33);
    expect(parseMemoryPressure('nope')).toBeNull();
  });
});
