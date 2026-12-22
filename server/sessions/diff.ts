// What a session changed and hasn't pushed, per git repo: Rajath reviews it here before he allows a push. Repos are
// the session's folder plus every repo holding a file the session wrote or edited (worktrees beside the repo
// included). Base = the nearest of its upstream and the usual base branches, so a branch cut from main in a master
// repo still shows only its own commits.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface RepoDiff { repo: string; branch: string; base: string; commits: number; diff: string; truncated: boolean }

const MAX = 2 * 1024 * 1024;

const git = (cwd: string, args: string[]): Promise<{ code: number; out: string }> => new Promise((resolve) => {
  execFile('git', ['-C', cwd, ...args], { timeout: 20_000, maxBuffer: MAX * 2 }, (err, stdout) => {
    resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: String(stdout) });
  });
});

async function toplevel(dir: string): Promise<string | null> {
  const r = await git(dir, ['rev-parse', '--show-toplevel']);
  return r.code === 0 ? r.out.trim() : null;
}

/** The nearest of: the upstream, origin/<branch>, the remote's default, main, master, releases/stable. */
async function baseRef(repo: string, branch: string): Promise<{ ref: string; from: string; commits: number } | null> {
  const up = await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const head = await git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const refs = [up.code === 0 ? up.out.trim() : '', `origin/${branch}`, head.out.trim(), 'origin/main', 'origin/master', 'origin/releases/stable'];
  let best: { ref: string; from: string; commits: number } | null = null;
  for (const ref of new Set(refs.filter(Boolean))) {
    const mb = await git(repo, ['merge-base', ref, 'HEAD']);
    if (mb.code !== 0) continue;
    const from = mb.out.trim();
    const commits = Number((await git(repo, ['rev-list', '--count', `${from}..HEAD`])).out.trim()) || 0;
    if (!best || commits < best.commits) best = { ref, from, commits };
  }
  return best;
}

async function repoDiff(repo: string): Promise<RepoDiff | null> {
  const branch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim();
  const base = await baseRef(repo, branch);
  let diff = (await git(repo, ['diff', '--no-color', '--find-renames', base?.from ?? 'HEAD'])).out;
  for (const f of (await git(repo, ['ls-files', '--others', '--exclude-standard'])).out.split('\n').filter(Boolean)) {
    // Worktrees symlink node_modules from the main checkout: not a change.
    if (diff.length > MAX || fs.lstatSync(path.join(repo, f), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    diff += (await git(repo, ['diff', '--no-color', '--no-index', '/dev/null', f])).out;
  }
  if (!diff.trim()) return null;
  return { repo, branch, base: base?.ref ?? 'HEAD', commits: base?.commits ?? 0, diff: diff.slice(0, MAX), truncated: diff.length > MAX };
}

/** Repos with unpushed or uncommitted changes, from the session's folder and the files it touched. */
export async function sessionDiff(cwd: string, files: string[]): Promise<RepoDiff[]> {
  const repos = new Set<string>();
  for (const dir of new Set([cwd, ...files.map((f) => path.dirname(f))])) {
    const top = await toplevel(dir);
    if (top) repos.add(top);
  }
  const out: RepoDiff[] = [];
  for (const r of repos) { const d = await repoDiff(r); if (d) out.push(d); }
  return out;
}
