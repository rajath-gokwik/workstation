// Setup page (M3): checks what a fresh install needs, and writes identity, the team plugin and folders into
// data/config.json. Dry run by default: it lists the changes; only an explicit non-dry run makes them.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Ctx } from './runs.ts';
import { applyTeam, readTeam, type Me } from './team.ts';
import { terminalsConfig } from './terminals/service.ts';

export interface SetupInput { me: Me; teamDir: string; workRoot: string; repoRoots: string[]; notesDir: string }
/** ok: true passes, false needs fixing, null is information only. */
export interface Check { id: string; label: string; ok: boolean | null; detail: string }
export interface Change { what: string; blocked?: string }

type Exec = (cmd: string, args: string[]) => Promise<{ ok: boolean; out: string }>;
const realExec: Exec = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 8000, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}`.trim() }));
});
let exec: Exec = realExec;
let skillsHome = path.join(os.homedir(), '.claude', 'skills');
/** Tests: fake commands and a temporary ~/.claude/skills. */
export function setSetupExec(e: Exec): void { exec = e; }
export function setSkillsHome(dir: string): void { skillsHome = dir; }

const expand = (p: string) => path.resolve(p.trim().replace(/^~(?=\/|$)/, os.homedir()));
const tilde = (p: string) => (p.startsWith(os.homedir()) ? '~' + p.slice(os.homedir().length) : p);

/** What the form starts with: the current config. */
export function currentInput(ctx: Ctx): SetupInput {
  const c = ctx.config;
  return { me: { ...c.me }, teamDir: c.team.dir, workRoot: c.sessions.workRoot, repoRoots: terminalsConfig(c).repoRoots, notesDir: c.notes.dir };
}

/** The team plugin's skills and where each should be linked so every Claude Code session loads it. */
/** Every skill in the plugin. The oncall and dev skills must be the plugin's; for the others (writing, pages…) a folder
 * of your own with the same name wins, so you can keep a personal version. */
function skillLinks(teamDir: string): { name: string; from: string; to: string; core: boolean }[] {
  const t = readTeam(teamDir);
  const core = [t.skills.oncall, t.skills.dev];
  const extra = fs.readdirSync(path.join(teamDir, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory() && !core.includes(d.name)).map((d) => d.name).sort();
  return [...core, ...extra].map((name) => ({ name, from: path.join(skillsHome, name), to: path.join(teamDir, 'skills', name), core: core.includes(name) }));
}

function linkState(l: { from: string; to: string }): 'ok' | 'missing' | 'other' {
  try {
    if (!fs.lstatSync(l.from)) return 'missing';
    return fs.realpathSync(l.from) === fs.realpathSync(l.to) ? 'ok' : 'other';
  } catch { return 'missing'; }
}

export async function checks(ctx: Ctx): Promise<Check[]> {
  const c = ctx.config;
  const [major, minor] = process.versions.node.split('.').map(Number);
  const [tmux, claude, gh] = await Promise.all([exec('tmux', ['-V']), exec(c.claudeBin, ['--version']), exec('gh', ['auth', 'status'])]);
  const out: Check[] = [
    { id: 'node', label: 'Node 22.5+', ok: major > 22 || (major === 22 && minor >= 5), detail: process.versions.node },
    { id: 'tmux', label: 'tmux', ok: tmux.ok, detail: tmux.ok ? tmux.out : 'brew install tmux' },
    { id: 'claude', label: 'Claude Code', ok: claude.ok, detail: claude.ok ? claude.out : `${c.claudeBin} not found: install Claude Code and sign in` },
    { id: 'gh', label: 'GitHub CLI signed in', ok: gh.ok, detail: gh.ok ? 'signed in' : 'gh auth login' },
    { id: 'chrome', label: 'Google Chrome', ok: fs.existsSync('/Applications/Google Chrome.app'), detail: 'reports, Jira attachments, Test runs' },
    { id: 'ca', label: 'Netskope CA bundle', ok: fs.existsSync(path.join(ctx.dataDir, 'ca.pem')) ? true : null, detail: 'data/ca.pem (README › Setup); only behind Netskope' },
    { id: 'me', label: 'Your Jira and Slack ids', ok: !!(c.me.jiraAccountId && c.me.slackUserId), detail: c.me.jiraAccountId && c.me.slackUserId ? c.me.name : 'Fill them in below' },
  ];
  let team: Check = { id: 'team', label: 'Team plugin', ok: false, detail: 'Choose the team plugin folder below' };
  if (c.team.dir) {
    try {
      const t = readTeam(c.team.dir);
      team = { id: 'team', label: 'Team plugin', ok: true, detail: `${t.team} · ${tilde(c.team.dir)}` };
      for (const l of skillLinks(c.team.dir)) {
        const st = linkState(l);
        out.push({ id: `skill:${l.name}`, label: `Skill ${l.name}`, ok: st === 'ok' || (st === 'other' && !l.core), detail: st === 'ok' ? `linked in ${tilde(skillsHome)}` : st === 'missing' ? 'not linked: run Setup' : l.core ? `${tilde(l.from)} is another folder: move it away, then run Setup` : `your own version in ${tilde(l.from)}` });
      }
    } catch (e) { team = { id: 'team', label: 'Team plugin', ok: false, detail: (e as Error).message }; }
  }
  out.splice(out.findIndex((x) => x.id === 'me') + 1, 0, team);
  out.push({ id: 'posting', label: 'Posting', ok: null, detail: c.executor.live ? 'Live: approved replies post and read back' : 'Dry run: approved replies are recorded, not posted (executor.live in config)' });
  return out;
}

/** The changes running Setup with this input would make. */
export function plan(ctx: Ctx, input: SetupInput): Change[] {
  const cur = currentInput(ctx);
  const changes: Change[] = [];
  const set = (what: string, a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) changes.push({ what }); };
  set(`Name: ${input.me.name}`, cur.me.name, input.me.name);
  set(`Jira account id: ${input.me.jiraAccountId || '(empty)'}`, cur.me.jiraAccountId, input.me.jiraAccountId);
  set(`Slack user id: ${input.me.slackUserId || '(empty)'}`, cur.me.slackUserId, input.me.slackUserId);
  const teamDir = input.teamDir ? expand(input.teamDir) : '';
  set(`Team plugin: ${tilde(teamDir) || '(none)'}`, cur.teamDir, teamDir);
  set(`Issue folders: ${tilde(expand(input.workRoot))} (restart)`, cur.workRoot, expand(input.workRoot));
  set(`Repo folders: ${input.repoRoots.map((r) => tilde(expand(r))).join(', ')}`, cur.repoRoots, input.repoRoots.map(expand));
  set(`Notes folder: ${tilde(expand(input.notesDir))} (restart)`, cur.notesDir, expand(input.notesDir));
  for (const d of [path.join(expand(input.workRoot), 'issues'), expand(input.notesDir)]) if (!fs.existsSync(d)) changes.push({ what: `Create ${tilde(d)}` });
  if (teamDir) {
    try {
      for (const l of skillLinks(teamDir)) {
        const st = linkState(l);
        if (st === 'missing') changes.push({ what: `Link ${tilde(l.from)} → ${tilde(l.to)}` });
        if (st === 'other' && l.core) changes.push({ what: `Link ${tilde(l.from)}`, blocked: `${tilde(l.from)} is another folder: move it away first` });
      }
    } catch (e) { changes.push({ what: `Team plugin ${tilde(teamDir)}`, blocked: (e as Error).message }); }
  }
  return changes;
}

/** Runs Setup. A dry run (the default) only returns the plan; nothing is written while any change is blocked. */
export function apply(ctx: Ctx, input: SetupInput, dryRun = true): { changes: Change[]; applied: boolean } {
  const changes = plan(ctx, input);
  if (dryRun || changes.some((c) => c.blocked) || !changes.length) return { changes, applied: false };
  const teamDir = input.teamDir ? expand(input.teamDir) : '';
  const file = path.join(ctx.dataDir, 'config.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
  raw.me = { ...input.me };
  raw.team = { dir: teamDir };
  raw.sessions = { ...(raw.sessions ?? {}), workRoot: expand(input.workRoot) };
  raw.terminals = { ...(raw.terminals ?? {}), repoRoots: input.repoRoots.map(expand) };
  raw.notes = { ...(raw.notes ?? {}), dir: expand(input.notesDir) };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  fs.mkdirSync(path.join(expand(input.workRoot), 'issues'), { recursive: true });
  fs.mkdirSync(expand(input.notesDir), { recursive: true });
  if (teamDir) {
    fs.mkdirSync(skillsHome, { recursive: true });
    for (const l of skillLinks(teamDir)) {
      if (linkState(l) !== 'missing') continue;
      // A link left by an old copy that is gone points nowhere: replace it.
      if (fs.lstatSync(l.from, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(l.from);
      fs.symlinkSync(l.to, l.from);
    }
  }
  // Identity and the team apply now; the folders fully on the next restart.
  ctx.config.me = { ...input.me };
  ctx.config.sessions.workRoot = raw.sessions.workRoot;
  ctx.config.notes.dir = raw.notes.dir;
  ctx.config.team = { dir: teamDir };
  (ctx.config as { terminals?: object }).terminals = raw.terminals;
  applyTeam(ctx.config);
  return { changes, applied: true };
}
