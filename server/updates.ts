// Updates from GitHub (sidebar › Update). `main` is the shared line; everyone else works on their own branch.
// The app's clone and the team plugin's clone are each checked once an hour against origin/main:
//   behind = commits main has that this clone doesn't; own = commits here that main doesn't (what you built).
// Update with nothing of your own is a plain fast-forward (scripts/update.sh pull). With your own changes it is the
// Maintainer's job (UPDATE.md): it merges by intent in a separate copy, checks it, and writes a card for you
// (data/update/card.json); Accept moves your branch to that result and restarts, Discard throws the copy away.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { msg } from './messages.ts';

export interface RepoState { behind: number; own: number }
/** What the Maintainer writes when its merge is ready (UPDATE.md). */
export interface UpdateCard {
  /** One line per new feature from main. */
  new: string[];
  /** Each of your own changes and what became of it. */
  yours: { what: string; outcome: 'kept' | 'adapted' | 'covered by main' | 'dropped'; note?: string }[];
  /** Calls only you can make; answer is null until you've answered in the Maintainer terminal. */
  choices: { question: string; answer: string | null }[];
  /** e.g. "npm test 412 passed · build ok · 6 pages checked". */
  checks: string;
  ready: boolean;
}
export interface UpdateState {
  app: RepoState; team: RepoState; checkedAt: string | null; error: string | null;
  /** https://github.com/<owner>/<repo> of the app's origin; null off GitHub. */
  repo: string | null;
  /** The Maintainer's merge in progress or ready (null when none). */
  card: UpdateCard | null; merging: boolean;
  /** On main only (the owner): teammates' u/* branches with commits main doesn't have. */
  branches: Branch[];
}
export interface Branch { name: string; author: string; at: string; commits: string[] }

const git = (cwd: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile('git', args, { cwd, timeout: 60_000, encoding: 'utf8' }, (err, out) => (err ? reject(err) : resolve(out.trim())));
});

async function repoState(dir: string): Promise<RepoState> {
  if (!dir || !fs.existsSync(path.join(dir, '.git'))) return { behind: 0, own: 0 };
  try { await git(dir, ['remote', 'get-url', 'origin']); } catch { return { behind: 0, own: 0 }; }
  await git(dir, ['fetch', '--quiet', 'origin', 'main']);
  const [behind, own] = (await git(dir, ['rev-list', '--left-right', '--count', 'origin/main...HEAD'])).split(/\s+/).map(Number);
  return { behind, own };
}

/** Teammates' branches ahead of main, newest first; only on the owner's clone (on main). */
async function branches(dir: string): Promise<Branch[]> {
  if (!fs.existsSync(path.join(dir, '.git'))) return [];
  try { if (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') return []; await git(dir, ['remote', 'get-url', 'origin']); } catch { return []; }
  await git(dir, ['fetch', '--quiet', '--prune', 'origin', '+refs/heads/u/*:refs/remotes/origin/u/*']);
  const refs = (await git(dir, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)\t%(authorname)\t%(committerdate:iso-strict)', 'refs/remotes/origin/u'])).split('\n').filter(Boolean);
  const out: Branch[] = [];
  for (const r of refs) {
    const [ref, author, at] = r.split('\t');
    // Nothing to pick when its files match main (its changes were merged, or dropped in an update); merges are noise.
    if (!(await git(dir, ['diff', '--stat', 'origin/main', ref]))) continue;
    const commits = (await git(dir, ['log', '--no-merges', '--format=%s', `origin/main..${ref}`])).split('\n').filter(Boolean);
    if (commits.length) out.push({ name: ref.replace(/^origin\//, ''), author, at, commits });
  }
  return out;
}

export function updates(o: { root: string; dataDir: string; teamDir: () => string; log: (m: string) => void; onChange: () => void; maintainer: (line: string) => Promise<void> }) {
  const cardFile = path.join(o.dataDir, 'update', 'card.json');
  const logFile = path.join(o.dataDir, 'update.log');
  const state: UpdateState = { app: { behind: 0, own: 0 }, team: { behind: 0, own: 0 }, checkedAt: null, error: null, repo: null, card: null, merging: false, branches: [] };
  void git(o.root, ['remote', 'get-url', 'origin']).then((u) => {
    const m = u.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/);
    state.repo = m ? `https://github.com/${m[1]}` : null;
  }, () => {});
  const readCard = () => {
    try { state.card = JSON.parse(fs.readFileSync(cardFile, 'utf8')) as UpdateCard; } catch { state.card = null; }
    state.merging = fs.existsSync(path.join(o.root, '.update'));
  };
  const check = async () => {
    try {
      const [app, team] = await Promise.all([repoState(o.root), repoState(o.teamDir())]);
      Object.assign(state, { app, team, branches: await branches(o.root), checkedAt: new Date().toISOString(), error: null });
    } catch (e) { state.error = (e as Error).message.split('\n')[0]; }
    o.onChange();
  };
  const script = (mode: string) => {
    const out = fs.openSync(logFile, 'a');
    spawn('/bin/zsh', [path.join(o.root, 'scripts', 'update.sh'), mode], { cwd: o.root, detached: true, stdio: ['ignore', out, out], env: { ...process.env, TEAM_DIR: o.teamDir() } }).unref();
    o.log(`update ${mode} started (log: ${logFile})`);
  };
  return {
    state: () => { readCard(); return state; },
    check,
    start() { void check(); setInterval(() => void check(), 60 * 60_000).unref(); },
    /** Update clicked: fast-forward when nothing of yours is in the way, else the Maintainer merges (UPDATE.md). */
    async apply(): Promise<'pull' | 'maintainer' | 'none'> {
      await check();
      const { app, team } = state;
      if (!app.behind && !team.behind) return 'none';
      if (!(app.behind && app.own) && !(team.behind && team.own)) { script('pull'); return 'pull'; }
      const what = (n: string, r: RepoState) => (r.behind ? `${n}: ${r.behind} new on main, ${r.own} of yours` : `${n}: up to date`);
      await o.maintainer(`Update from main: follow UPDATE.md (${what('app', app)}; ${what('team plugin', team)}).`);
      return 'maintainer';
    },
    accept() { script('accept'); },
    /** The owner's Review on a teammate's branch: the Maintainer lists each change with its call (UPDATE.md). */
    review(name: string) {
      if (!state.branches.some((b) => b.name === name)) throw new Error(msg('update.noBranch', { name }));
      return o.maintainer(`Review branch ${name}: follow UPDATE.md › Picking from a teammate's branch.`);
    },
    discard() { fs.rmSync(cardFile, { force: true }); script('discard'); },
  };
}
