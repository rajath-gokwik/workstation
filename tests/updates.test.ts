import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { updates } from '../server/updates.ts';

const tmp: string[] = [];
const dirOf = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-upd-')); tmp.push(d); return d; };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x', ...args], { cwd, encoding: 'utf8' }).trim();
const commit = (cwd: string, file: string) => { fs.writeFileSync(path.join(cwd, file), file); git(cwd, 'add', file); git(cwd, 'commit', '-qm', `add ${file}`); };
afterEach(() => { for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** origin (bare) with main; the owner's clone on main; a teammate's clone on u/mate. */
function setup() {
  const root = dirOf();
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const owner = path.join(root, 'owner');
  git(root, 'clone', '-q', origin, owner);
  git(owner, 'checkout', '-q', '-b', 'main');
  commit(owner, 'a');
  git(owner, 'push', '-q', 'origin', 'main');
  const mate = path.join(root, 'mate');
  git(root, 'clone', '-q', origin, mate);
  git(mate, 'checkout', '-q', '-b', 'u/mate');
  return { owner, mate };
}
const make = (root: string, sent: string[] = []) => updates({ root, dataDir: dirOf(), teamDir: () => '', log: () => {}, onChange: () => {}, maintainer: async (l) => { sent.push(l); } });

describe('updates', { timeout: 30_000 }, () => {
  it('counts what main has new and what is yours; nothing without a GitHub origin', async () => {
    const { owner, mate } = setup();
    commit(owner, 'b'); git(owner, 'push', '-q', 'origin', 'main');
    commit(mate, 'mine');
    const u = make(mate);
    await u.check();
    expect(u.state().app).toEqual({ behind: 1, own: 1 });
    const lone = dirOf(); git(lone, 'init', '-q'); commit(lone, 'x');
    const l = make(lone); await l.check();
    expect(l.state().app).toEqual({ behind: 0, own: 0 });
  });

  it('with your own changes in the way, Update goes to the Maintainer (UPDATE.md)', async () => {
    const { owner, mate } = setup();
    commit(owner, 'b'); git(owner, 'push', '-q', 'origin', 'main');
    commit(mate, 'mine');
    const sent: string[] = [];
    expect(await make(mate, sent).apply()).toBe('maintainer');
    expect(sent[0]).toBe('Update from main: follow UPDATE.md (app: 1 new on main, 1 of yours; team plugin: up to date).');
  });

  it("the owner on main sees teammates' branches that are ahead of main, and only those", async () => {
    const { owner, mate } = setup();
    commit(mate, 'feature'); git(mate, 'push', '-q', 'origin', 'u/mate');
    git(mate, 'checkout', '-q', '-b', 'u/idle', 'origin/main'); git(mate, 'push', '-q', 'origin', 'u/idle');
    const u = make(owner); await u.check();
    expect(u.state().branches.map((b) => [b.name, b.commits])).toEqual([['u/mate', ['add feature']]]);
    // a branch whose files match main again (its change undone) has nothing to pick
    git(mate, 'checkout', '-q', '-b', 'u/undone', 'origin/main'); commit(mate, 'tmp'); git(mate, 'rm', '-q', 'tmp'); git(mate, 'commit', '-qm', 'drop tmp'); git(mate, 'push', '-q', 'origin', 'u/undone');
    await u.check();
    expect(u.state().branches.map((b) => b.name)).toEqual(['u/mate']);
    const m = make(mate); await m.check();
    expect(m.state().branches).toEqual([]); // not on main: not the owner's view
  });
});
