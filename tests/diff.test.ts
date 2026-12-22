import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sessionDiff } from '../server/sessions/diff.ts';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' }).toString();

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-diff-')));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'a.ts'), 'one\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'base'); g(repo, 'push', '-q', 'origin', 'HEAD:main');
  g(repo, 'remote', 'set-head', 'origin', 'main');
  return { root, repo };
}

describe('session diff', { timeout: 20_000 }, () => {
  it('shows unpushed commits, uncommitted edits and new files against where the branch left main', async () => {
    const { root, repo } = setup();
    g(repo, 'checkout', '-qb', 'fix');
    fs.writeFileSync(path.join(repo, 'b.ts'), 'committed\n');
    g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'fix');
    fs.writeFileSync(path.join(repo, 'a.ts'), 'two\n');
    fs.writeFileSync(path.join(repo, 'c.ts'), 'new\n');
    fs.symlinkSync(root, path.join(repo, 'node_modules'));
    // The session runs in a non-git folder and edited a file in the repo.
    const out = await sessionDiff(root, [path.join(repo, 'a.ts')]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ repo, branch: 'fix', base: 'origin/main', commits: 1, truncated: false });
    for (const s of ['+committed', '-one', '+two', '+new']) expect(out[0].diff).toContain(s);
    expect(out[0].diff).not.toContain('node_modules');
  });

  it('a branch cut from main in a repo whose default is master counts from main', async () => {
    const { repo } = setup();
    g(repo, 'checkout', '-qb', 'master');
    fs.writeFileSync(path.join(repo, 'm.ts'), 'old\n');
    g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'old master'); g(repo, 'push', '-q', 'origin', 'master');
    g(repo, 'remote', 'set-head', 'origin', 'master');
    g(repo, 'checkout', '-qb', 'fix', 'origin/main');
    fs.writeFileSync(path.join(repo, 'f.ts'), 'fix\n');
    g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'fix');
    const [d] = await sessionDiff(repo, []);
    expect(d).toMatchObject({ base: 'origin/main', commits: 1 });
    expect(d.diff).not.toContain('m.ts');
  });

  it('pushed branch with nothing new: no repo listed', async () => {
    const { repo } = setup();
    expect(await sessionDiff(repo, [])).toEqual([]);
  });
});
