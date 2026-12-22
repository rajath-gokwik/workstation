import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAINTENANCE, Maintenance } from '../server/maintenance.ts';
import { tmpCtx } from './helpers.ts';

const DAY = 86_400_000;
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { encoding: 'utf8' }).trim();

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-'));
  git(dir, 'init', '-q');
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}
const commit = (dir: string, n: number) => { for (let i = 0; i < n; i++) git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', `c${i}`); };

function setup(cfg = DEFAULT_MAINTENANCE) {
  const ctx = tmpCtx();
  const a = repo(); const b = repo();
  const m = new Maintenance(ctx, { console: a, skill: b }, cfg);
  const typed: string[] = [];
  let state = { claude: 'idle' as string | null, activityMs: 0 };
  m.maintainer = async () => state;
  m.send = async (l) => { typed.push(l); };
  return { ctx, m, a, b, typed, setState: (s: typeof state) => { state = s; } };
}

describe('maintenance passes', () => {
  it('is never due before a first pass is recorded', async () => {
    const { m, typed } = setup();
    expect(m.status()).toMatchObject({ due: false, last: null });
    expect(await m.tick()).toBe(false);
    expect(typed).toEqual([]);
  });

  it('is due after everyDays, or after a commit burst once minDays passed; done resets it', async () => {
    const { m, a, b } = setup();
    const t0 = Date.parse('2026-12-06T08:00:00Z');
    m.done(t0);
    commit(a, 40); commit(b, 25);
    expect(m.status(t0 + 2 * DAY)).toMatchObject({ due: false, commits: { console: 40, skill: 25 } }); // burst, but too soon
    expect(m.status(t0 + 5 * DAY).due).toBe(true); // 65 commits after 4+ days
    m.done(t0 + 5 * DAY);
    expect(m.status(t0 + 6 * DAY)).toMatchObject({ due: false, commits: { console: 0, skill: 0 } });
    expect(m.status(t0 + 20 * DAY).due).toBe(true); // 14 days, no commits needed
  }, 30_000); // 65 real git commits: slow in a full parallel run

  it('types one line into the idle Maintainer, once, and again only 3 days later', async () => {
    const { m, typed, setState } = setup();
    const t0 = Date.now() - 15 * DAY;
    m.done(t0);
    setState({ claude: 'working', activityMs: 0 });
    expect(await m.tick()).toBe(false); // busy
    setState({ claude: 'idle', activityMs: Date.now() - 60_000 });
    expect(await m.tick()).toBe(false); // idle, but only for a minute
    setState({ claude: 'idle', activityMs: 0 });
    expect(await m.tick()).toBe(true);
    expect(typed).toHaveLength(1);
    expect(typed[0]).toMatch(/^Maintenance pass due \(15 days/);
    expect(typed[0]).toContain('MAINTENANCE.md');
    expect(typed[0]).not.toContain('\n');
    expect(await m.tick()).toBe(false); // already sent
    expect(await m.tick(Date.now() + 3 * DAY + 1000)).toBe(true); // no pass recorded 3 days later: once more
  });

  it('Run maintenance starts a pass now, due or not, busy or not', async () => {
    const { m, typed, setState } = setup();
    m.done(Date.now() - DAY);
    setState({ claude: 'working', activityMs: Date.now() });
    await m.runNow();
    expect(typed).toHaveLength(1);
    expect(typed[0]).toMatch(/^Maintenance pass due \(started by you/);
    expect(typed[0]).toContain('MAINTENANCE.md');
    expect(typed[0]).toMatch(/first fix every open feedback item.*walkthrough/);
  });

  it('a recorded pass starts the walkthrough, and nothing else does (21 Dec)', async () => {
    const { m } = setup();
    let walks = 0;
    m.onDone = () => { walks++; };
    await m.runNow();
    expect(walks).toBe(0);
    m.done();
    expect(walks).toBe(1);
  });

  it('off in config never types', async () => {
    const { m, typed } = setup({ ...DEFAULT_MAINTENANCE, enabled: false });
    m.done(Date.now() - 30 * DAY);
    expect(await m.tick()).toBe(false);
    expect(typed).toEqual([]);
  });
});
