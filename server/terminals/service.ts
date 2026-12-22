// Terminals: rows in the `terminals` table, liveness from tmux (the source of truth). tmux sessions are
// independent of this server, so a restart of the console never touches them.
import { ROOT } from '../paths.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { contextTokens, findTranscript, isSessionId } from '../sessions/transcript.ts';
import {
  attachCommand, type ClaudeLaunch, type ClaudeScreen, COMMAND_KINDS, CONSOLE_DEV_SLUG, lastMeaningfulLine, oneLine, screenState, resolveTmuxBin, sessionName, TerminalError, Tmux, uniqueSlug,
  validateName, type CommandKind,
} from './tmux.ts';

export interface TerminalRow {
  id: number; slug: string; name: string; cwd: string; command: CommandKind; pinned: number; created_at: string; updated_at: string;
  /** The Claude Code session this terminal runs (started with --session-id, resumed with --resume). */
  claude_session_id: string | null;
  /** Issue sessions belong to their issue page; every other session has no owner. */
  owner_type: 'issue' | null;
  owner_id: number | null;
  /** 1 while it should be running: after a reboot or crash the console starts these again (resuming Claude). */
  want_running: number;
  /** When Claude was last brought back with --resume (shown as "resumed conversation from …"). */
  resumed_at: string | null;
  /** What the session is for (your description; a Jira key in it or the name is kept in jira_key). */
  note: string | null;
  jira_key: string | null;
  /** PR URLs the session reported (report_prs), JSON array. */
  prs_json: string | null;
  /** Design / review pages the session published (report_page), JSON array of {url, title}. */
  pages_json: string | null;
  /** The last Test run (Test button → report_test), JSON TestRun. */
  test_json: string | null;
  /** Review sessions only: the proposed review and what was posted (ReviewDraft). */
  review_json: string | null;
  /** Quick checks only: when it was started (deleting is always by hand). */
  quick_at: string | null;
  /** Pinned to the top of Tasks and the sidebar (☆), when; null = not pinned. (`pinned` is the Maintainer's own flag.) */
  starred_at: string | null;
  /** Task journey (21 Dec): each reported PR's role, what the session reported per route station, writes you approved. */
  pr_roles_json?: string | null; stages_json?: string | null; sent_json?: string | null;
  /** When he last typed into it or opened it (the Tasks list sorts by this); null before 10 Dec. */
  used_at: string | null;
  /** 1 once marked done (merged PRs, or by you); done sessions stop after a while idle and resume when you type. */
  done: number;
}

export type TerminalStatus = 'running' | 'idle' | 'exited' | 'stopped';

export interface TerminalView extends TerminalRow {
  tmux: string;
  attach: string;
  status: TerminalStatus;
  /** Seconds since epoch of the last output (tmux window_activity), or null when stopped. */
  activity_at: number | null;
  last_line: string;
  clients: number;
  program: string | null;
  /** For Claude sessions: what its screen shows right now (null when stopped or a shell). */
  claude: ClaudeScreen | null;
  /** Claude sessions: how full the conversation is (last turn's input tokens), the window and the fresh-start mark. */
  context: { tokens: number; window: number; freshAt: number } | null;
}

export interface TerminalsConfig {
  tmuxBin: string | null;
  /** Seconds of no output after which a running session counts as idle. */
  idleAfterSec: number;
  consoleDev: { autoStart: boolean; name: string; cwd: string; command: CommandKind };
  /** Roots scanned for recent git repos in the folder picker. */
  repoRoots: string[];
  /**
   * A message sent to a stopped session that resumes: typed this many seconds after Claude is up, not passed as its
   * first prompt — the MCP servers (KwikScout over HTTP) are still connecting at launch (#64: a re-check ran with
   * signoz/atlassian/ops "still connecting" and skipped the live signal). 0 = first prompt, as for a new session.
   */
  resumeTypeDelaySec: number;
  /** From sessions.autoFreshTokens (not a terminals key): the context meter measures against it. */
  freshAtTokens: number;
}

const HOME = os.homedir();
export const DEFAULT_TERMINALS_CONFIG: Omit<TerminalsConfig, 'freshAtTokens'> = {
  tmuxBin: null,
  idleAfterSec: 60,
  consoleDev: { autoStart: true, name: 'Maintainer', cwd: ROOT, command: 'claude-bypass' },
  repoRoots: [path.join(HOME, 'Desktop', 'gokwik_repos')],
  resumeTypeDelaySec: 15,
};

/** Claude Code's context window: sessions auto-compact near 970k (transcripts, 10 Dec). */
export const CONTEXT_WINDOW = 1_000_000;

/** The optional `terminals` section of data/config.json over the defaults (config.ts stays untouched). */
export function terminalsConfig(config: object): TerminalsConfig {
  const over = ((config as { terminals?: Partial<TerminalsConfig> }).terminals ?? {}) as Partial<TerminalsConfig>;
  return {
    ...DEFAULT_TERMINALS_CONFIG, ...over,
    freshAtTokens: (config as { sessions?: { autoFreshTokens?: number } }).sessions?.autoFreshTokens || DEFAULT_CONFIG.sessions.autoFreshTokens,
    consoleDev: { ...DEFAULT_TERMINALS_CONFIG.consoleDev, ...(over.consoleDev ?? {}) },
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS terminals (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  command TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  claude_session_id TEXT,
  owner_type TEXT,
  owner_id INTEGER,
  want_running INTEGER NOT NULL DEFAULT 0,
  resumed_at TEXT,
  note TEXT,
  jira_key TEXT,
  prs_json TEXT,
  done INTEGER NOT NULL DEFAULT 0,
  pages_json TEXT,
  test_json TEXT,
  review_json TEXT,
  quick_at TEXT,
  used_at TEXT
);`;

/** What the console adds to a Claude session it starts: hook settings, MCP config, environment. */
export interface SessionLauncher {
  settings: () => string | null;
  mcpConfig: (row: TerminalRow) => string | null;
  env: (row: TerminalRow) => Record<string, string>;
  /**
   * The console's standing instructions for this session (how to work, its incident, what console messages mean),
   * rebuilt on every start and resume and appended to the system prompt — so the conversation shows only a short
   * first line. Null = none (Maintainer, shells).
   */
  instructions?: (row: TerminalRow) => string | null;
}

/** resume = an existing Claude session id to continue (Atlas opens a past session this way). */
export interface StartOptions { name: unknown; cwd: unknown; command?: unknown; owner?: { type: 'issue'; id: number }; prompt?: string | null; note?: string | null; jira_key?: string | null; quick_at?: string | null; resume?: string | null }

const now = () => new Date().toISOString();
const tilde = (p: string) => (p === HOME ? '~' : p.startsWith(HOME + '/') ? '~' + p.slice(HOME.length) : p);

/** Absolute, existing directory inside your home folder (resolved through symlinks). */
export function validateCwd(raw: unknown, home = HOME): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new TerminalError('folder is required');
  let p = raw.trim();
  if (p === '~' || p.startsWith('~/')) p = path.join(home, p.slice(1));
  if (!path.isAbsolute(p)) throw new TerminalError('folder must be an absolute path');
  let real: string;
  try { real = fs.realpathSync(p); } catch { throw new TerminalError(`folder not found: ${tilde(p)}`); }
  if (!fs.statSync(real).isDirectory()) throw new TerminalError(`not a folder: ${tilde(p)}`);
  const realHome = fs.realpathSync(home);
  if (real !== realHome && !real.startsWith(realHome + path.sep)) throw new TerminalError('folder must be inside your home folder');
  return real;
}

/** tmux's pane_current_command for Claude Code: "claude", or its version number (newer CLIs name the process e.g. "2.1.332"). */
export function isClaudeProgram(command: string): boolean {
  return /claude/i.test(command) || /^\d+\.\d+\.\d+$/.test(command.trim());
}

export function validateCommand(raw: unknown): CommandKind {
  if (!COMMAND_KINDS.includes(raw as CommandKind)) throw new TerminalError(`command must be one of ${COMMAND_KINDS.join(', ')}`);
  return raw as CommandKind;
}

export interface Folder { path: string; label: string; group: 'recent' | 'repo' | 'home' }

export class Terminals {
  readonly tmux: Tmux;
  private cache: { at: number; views: TerminalView[] } | null = null;
  private pending: Promise<TerminalView[]> | null = null;
  private gen = 0;
  /** Transcript tail reads, kept until the file grows. */
  private ctxCache = new Map<string, { size: number; tokens: number }>();

  constructor(private db: DatabaseSync, readonly cfg: TerminalsConfig, private log: (m: string) => void = () => {}, readonly home = HOME) {
    this.db.exec(SCHEMA);
    const cols = new Set((this.db.prepare('PRAGMA table_info(terminals)').all() as { name: string }[]).map((c) => c.name));
    for (const c of ['pages_json', 'test_json', 'review_json', 'quick_at', 'used_at', 'starred_at', 'pr_roles_json', 'stages_json', 'sent_json']) if (!cols.has(c)) this.db.exec(`ALTER TABLE terminals ADD COLUMN ${c} TEXT`);
    this.tmux = new Tmux(resolveTmuxBin(cfg.tmuxBin));
  }

  launcher: SessionLauncher | null = null;
  /** Called after a session (re)starts, e.g. so a page can show it. */
  onStarted: (row: TerminalRow) => void = () => {};

  /** Marks a session done / open again, or stores its PR or page list. */
  setFields(id: number, f: Partial<Pick<TerminalRow, 'done' | 'prs_json' | 'pages_json' | 'test_json' | 'review_json' | 'quick_at' | 'jira_key' | 'starred_at' | 'pr_roles_json' | 'stages_json' | 'sent_json'>>): void {
    const keys = Object.keys(f);
    if (!keys.length) return;
    this.db.prepare(`UPDATE terminals SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...(Object.values(f) as (string | number | null)[]), now(), id);
    this.invalidate();
  }

  /** He used the session (typed into it, opened it): only used_at moves, nothing else changes. */
  touch(id: number): void {
    this.db.prepare('UPDATE terminals SET used_at = ? WHERE id = ?').run(now(), id);
    this.invalidate();
  }

  rowByOwner(type: 'issue', id: number): TerminalRow | null {
    return (this.db.prepare('SELECT * FROM terminals WHERE owner_type = ? AND owner_id = ? ORDER BY id DESC').get(type, id) as TerminalRow | undefined) ?? null;
  }

  /**
   * Starts the row's tmux session. Claude kinds always get a known session id: resumed when its transcript
   * exists (copied into this folder's project if it ran elsewhere), started fresh with that id otherwise.
   */
  private async launch(r: TerminalRow, prompt: string | null = null): Promise<'new' | 'resumed' | 'shell'> {
    if (r.command === 'shell') {
      await this.tmux.create(r.slug, r.cwd, r.command);
      this.db.prepare('UPDATE terminals SET want_running = 1, updated_at = ? WHERE id = ?').run(now(), r.id);
      return 'shell';
    }
    let sid = isSessionId(r.claude_session_id) ? r.claude_session_id : null;
    const resume = !!sid && !!findTranscript(sid, r.cwd);
    if (!sid) sid = crypto.randomUUID();
    const settings = this.launcher?.settings() ?? null;
    const system = this.launcher?.instructions?.(r) ?? null;
    const launch: ClaudeLaunch = { sessionId: sid, resume, settings, mcpConfig: this.launcher?.mcpConfig(r) ?? null, prompt: !!prompt, system: !!system };
    const env: Record<string, string> = { ...(this.launcher?.env(r) ?? {}), OC_TERMINAL: String(r.id) };
    if (prompt) env.OC_PROMPT = prompt;
    if (system) env.OC_SYSTEM = system;
    await this.tmux.create(r.slug, r.cwd, r.command, launch, env);
    this.db.prepare('UPDATE terminals SET claude_session_id = ?, want_running = 1, resumed_at = ?, updated_at = ? WHERE id = ?')
      .run(sid, resume ? now() : r.resumed_at, now(), r.id);
    this.invalidate();
    if (!process.env.VITEST) void this.acceptTrust(r.slug);
    this.onStarted(this.row(r.id)!);
    return resume ? 'resumed' : 'new';
  }

  /**
   * A folder Claude hasn't seen asks "trust this folder?" before anything runs. The console picked the folder
   * (a session you started, an issue workspace), so it answers yes. Watches for ~20s.
   */
  private async acceptTrust(slug: string): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await new Promise((res) => setTimeout(res, i === 0 ? 1500 : 1000));
      const cap = await this.tmux.capture(slug);
      if (/esc to interrupt|\? for shortcuts|bypass permissions on/i.test(cap)) return;
      if (!/trust this folder/i.test(cap)) continue;
      const onYes = /❯\s*\d*\.?\s*Yes, I trust/.test(cap);
      try { if (onYes) await this.tmux.keys(slug, 'Enter'); else await this.tmux.keys(slug, 'Down'); } catch { return; }
      if (onYes) { this.log(`${sessionName(slug)}: trusted its folder`); return; }
    }
  }

  /** Starts a session for an owner (or anyone) in a new row. */
  async start(input: StartOptions): Promise<TerminalView> {
    const name = validateName(input.name);
    const cwd = validateCwd(input.cwd, this.home);
    const command = validateCommand(input.command ?? 'claude-bypass');
    const taken = new Set(this.rows().map((r) => r.slug));
    for (const s of (await this.tmux.panes()).keys()) taken.add(s.slice(3));
    const slug = uniqueSlug(name, taken);
    const t = now();
    const res = this.db.prepare('INSERT INTO terminals (slug, name, cwd, command, pinned, created_at, updated_at, owner_type, owner_id, note, jira_key, quick_at, claude_session_id) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(slug, name, cwd, command, t, t, input.owner?.type ?? null, input.owner?.id ?? null, input.note ?? null, input.jira_key ?? null, input.quick_at ?? null, isSessionId(input.resume) ? input.resume : null);
    const id = Number(res.lastInsertRowid);
    try { await this.launch(this.row(id)!, input.prompt ?? null); } catch (e) { this.db.prepare('DELETE FROM terminals WHERE id = ?').run(id); throw e; }
    this.invalidate();
    this.log(`terminal ${sessionName(slug)} started (${command}) in ${tilde(cwd)}`);
    return this.get(id);
  }

  /** Makes sure the row's session runs (resuming Claude); `prompt` is sent as the first message when it had to start. */
  async ensureRunning(id: number, prompt: string | null = null): Promise<'running' | 'new' | 'resumed' | 'shell'> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    const p = (await this.tmux.panes()).get(sessionName(r.slug));
    if (p && !p.dead) return 'running';
    if (!fs.existsSync(r.cwd)) throw new TerminalError(`folder no longer exists: ${tilde(r.cwd)}`, 409);
    if (p?.dead) await this.tmux.kill(r.slug);
    return this.launch(r, prompt);
  }

  /**
   * After a reboot/crash: start again the sessions that were running (Claude resumes its conversation) — at most `limit`
   * alive, most recently used first. The rest are marked stopped and resume when he opens or types into them.
   */
  async restoreAll(limit = Infinity): Promise<number> {
    const panes = await this.tmux.panes();
    let n = 0;
    const alive = this.rows().filter((r) => !r.pinned && panes.has(sessionName(r.slug))).length;
    const want = this.rows().filter((r) => !r.pinned && r.want_running && !panes.has(sessionName(r.slug)) && fs.existsSync(r.cwd))
      .sort((a, b) => (b.resumed_at ?? b.updated_at).localeCompare(a.resumed_at ?? a.updated_at));
    const keep = want.slice(0, Math.max(0, limit - alive));
    for (const r of want.slice(keep.length)) this.db.prepare('UPDATE terminals SET want_running = 0 WHERE id = ?').run(r.id);
    if (want.length > keep.length) this.log(`restore: ${want.length - keep.length} idle session(s) left stopped (max ${limit} alive); they resume when opened`);
    for (const r of keep) {
      try { await this.launch(r); n++; this.log(`terminal ${sessionName(r.slug)} restored${r.claude_session_id ? ' (Claude resumed)' : ''}`); }
      catch (e) { this.log(`terminal ${sessionName(r.slug)}: restore failed: ${(e as Error).message}`); }
    }
    return n;
  }

  /** The transcript file of the row's Claude session, if any. */
  transcriptFile(r: TerminalRow): string | null {
    return r.claude_session_id ? findTranscript(r.claude_session_id, r.cwd) : null;
  }

  /** Types a one-line notice only if the session is running Claude right now; never starts or resumes it. */
  async notifyIfRunning(id: number, text: string): Promise<boolean> {
    const r = this.row(id);
    if (!r || r.command === 'shell') return false;
    const p = (await this.tmux.panes()).get(sessionName(r.slug));
    if (!p || !isClaudeProgram(p.command)) return false;
    await this.tmux.paste(r.slug, text.replace(/[\r\n]+/g, ' ').slice(0, 1000));
    this.invalidate();
    return true;
  }

  /** Types a message into the session (multi-line kept), starting/resuming it first when needed. */
  /** When Workstation last typed into each session: its own prompts aren't him coming back to it (#90). */
  readonly lastSent = new Map<number, number>();

  async send(id: number, text: string): Promise<'sent' | 'started'> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    this.lastSent.set(id, Date.now());
    // eslint-disable-next-line no-control-regex
    const clean = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u001b]/g, '').trim().slice(0, 20_000);
    if (!clean) throw new TerminalError('empty message');
    if (r.command === 'shell') throw new TerminalError('this terminal runs a shell, not Claude — type in the terminal', 409);
    const delayed = this.cfg.resumeTypeDelaySec > 0 && !!this.transcriptFile(r) && !(await this.isUp(r));
    const state = await this.ensureRunning(id, delayed ? null : clean);
    if (state !== 'running') {
      if (delayed) void this.typeOnceUp(r, clean).catch((e) => this.log(`terminal ${sessionName(r.slug)}: typing after resume failed: ${(e as Error).message}`));
      return 'started';
    }
    const p = (await this.tmux.panes()).get(sessionName(r.slug));
    if (p && !isClaudeProgram(p.command)) throw new TerminalError(`the session is running ${p.command || 'something else'}, not Claude — restart it first`, 409);
    await this.tmux.paste(r.slug, clean);
    this.invalidate();
    return 'sent';
  }

  private async isUp(r: TerminalRow): Promise<boolean> {
    const p = (await this.tmux.panes()).get(sessionName(r.slug));
    return !!p && !p.dead;
  }

  /** After a resume: wait for Claude to be running, give its MCP servers resumeTypeDelaySec to connect, then type. */
  private async typeOnceUp(r: TerminalRow, text: string): Promise<void> {
    const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
    for (let i = 0; i < 40; i++) {
      const p = (await this.tmux.panes()).get(sessionName(r.slug));
      if (p && !p.dead && isClaudeProgram(p.command)) break;
      await sleep(500);
    }
    await sleep(this.cfg.resumeTypeDelaySec * 1000);
    await this.tmux.paste(r.slug, text);
    this.invalidate();
  }

  /** Answers Claude Code's "Do you want to proceed?" prompt: 1 = Yes, Esc = No. */
  async answerPrompt(id: number, allow: boolean): Promise<void> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    const cap = await this.tmux.capture(r.slug);
    if (!/Do you want to proceed\?/i.test(cap)) throw new TerminalError('Claude isn’t asking anything right now', 409);
    await this.tmux.keys(r.slug, allow ? '1' : 'Escape');
    this.invalidate();
  }

  /** Answers a question dialog: each question's option number, then "1. Submit answers" when there are several. */
  async answerQuestion(id: number, picks: number[]): Promise<void> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    if (!picks.length || picks.some((n) => !Number.isInteger(n) || n < 1 || n > 9)) throw new TerminalError('pick an option for every question', 400);
    if (!/enter to select · esc to cancel/i.test(await this.tmux.capture(r.slug))) throw new TerminalError('Claude isn’t asking anything right now', 409);
    for (const n of picks) await this.tmux.keys(r.slug, String(n));
    if (picks.length > 1) await this.tmux.keys(r.slug, '1');
    this.invalidate();
  }

  rows(): TerminalRow[] {
    return this.db.prepare('SELECT * FROM terminals ORDER BY pinned DESC, created_at, id').all() as unknown as TerminalRow[];
  }
  row(id: number): TerminalRow | null {
    return (this.db.prepare('SELECT * FROM terminals WHERE id = ?').get(id) as TerminalRow | undefined) ?? null;
  }
  rowBySlug(slug: string): TerminalRow | null {
    return (this.db.prepare('SELECT * FROM terminals WHERE slug = ?').get(slug) as TerminalRow | undefined) ?? null;
  }

  private invalidate() { this.cache = null; this.pending = null; this.gen++; }

  /** All terminals with live status. Cached for 1.5s: the sidebar polls, several tabs may be open. Concurrent callers share
   * the run in flight (each used to start its own: /api/terminals took 9 s under load, PM #28). */
  list(fresh = false): Promise<TerminalView[]> {
    if (!fresh && this.cache && Date.now() - this.cache.at < 1500) return Promise.resolve(this.cache.views);
    if (!fresh && this.pending) return this.pending;
    const run = this.load().finally(() => { if (this.pending === run) this.pending = null; });
    this.pending = run;
    return run;
  }

  private async load(): Promise<TerminalView[]> {
    const gen = this.gen;
    const panes = await this.tmux.panes();
    const nowSec = Date.now() / 1000;
    const views = await Promise.all(this.rows().map(async (r): Promise<TerminalView> => {
      const p = panes.get(sessionName(r.slug));
      const base = { ...r, tmux: sessionName(r.slug), attach: attachCommand(r.slug), context: this.contextOf(r) };
      if (!p) return { ...base, status: 'stopped', activity_at: null, last_line: '', clients: 0, program: null, claude: null };
      const status: TerminalStatus = p.dead ? 'exited' : nowSec - p.activity <= this.cfg.idleAfterSec ? 'running' : 'idle';
      const cap = await this.tmux.capture(r.slug);
      const claude = !p.dead && r.command !== 'shell' && isClaudeProgram(p.command) ? screenState(cap) : null;
      return { ...base, status, activity_at: p.activity || null, last_line: lastMeaningfulLine(cap), clients: p.attached, program: p.dead ? null : p.command, claude };
    }));
    if (gen === this.gen) this.cache = { at: Date.now(), views }; // a write during the run makes it stale
    return views;
  }

  private contextOf(r: TerminalRow): TerminalView['context'] {
    const file = r.command === 'shell' ? null : this.transcriptFile(r);
    if (!file) return null;
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    let c = this.ctxCache.get(file);
    if (c?.size !== size) this.ctxCache.set(file, c = { size, tokens: contextTokens(file) });
    return { tokens: c.tokens, window: CONTEXT_WINDOW, freshAt: this.cfg.freshAtTokens };
  }

  async get(id: number): Promise<TerminalView> {
    const v = (await this.list()).find((t) => t.id === id);
    if (!v) throw new TerminalError('terminal not found', 404);
    return v;
  }



  /** Kills the session if it exists and starts it again (Claude resumes its conversation). */
  async restart(id: number): Promise<TerminalView> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    if (!fs.existsSync(r.cwd)) throw new TerminalError(`folder no longer exists: ${tilde(r.cwd)}`, 409);
    await this.tmux.kill(r.slug);
    const how = await this.launch(r);
    this.invalidate();
    this.log(`terminal ${sessionName(r.slug)} restarted${how === 'resumed' ? ' (Claude resumed)' : ''}`);
    return this.get(id);
  }

  /** Starts a fresh Claude conversation in the same folder (the old one stays on disk). */
  async restartFresh(id: number, prompt: string | null = null): Promise<TerminalView> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    await this.tmux.kill(r.slug);
    this.db.prepare('UPDATE terminals SET claude_session_id = NULL, resumed_at = NULL WHERE id = ?').run(id);
    await this.launch(this.row(id)!, prompt);
    this.invalidate();
    return this.get(id);
  }

  async stop(id: number): Promise<TerminalView> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    await this.tmux.kill(r.slug);
    this.db.prepare('UPDATE terminals SET want_running = 0, updated_at = ? WHERE id = ?').run(now(), id);
    this.invalidate();
    this.log(`terminal ${sessionName(r.slug)} stopped`);
    return this.get(id);
  }

  /**
   * Forgets a terminal. `stop` kills its tmux session first (Delete on the Sessions page); without it a live one is
   * refused. Maintainer and issue sessions can't be deleted here (an issue's session belongs to its issue). The Claude
   * conversation stays on disk under ~/.claude/projects. Issues it settled (`handled_by`) forget it, so their wrap-up
   * doesn't wait on a session that's gone.
   */
  async remove(id: number, opts: { stop?: boolean } = {}): Promise<void> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    if (r.pinned) throw new TerminalError('the Maintainer terminal is built in and can’t be removed', 409);
    if (r.owner_type) throw new TerminalError('this is an issue’s session — it goes away with its issue', 409);
    if (await this.tmux.hasSession(r.slug)) {
      if (!opts.stop) throw new TerminalError('stop the session before removing it', 409);
      await this.tmux.kill(r.slug);
    }
    this.db.prepare('DELETE FROM terminals WHERE id = ?').run(id);
    try { this.db.prepare('UPDATE issues SET handled_by = NULL WHERE handled_by = ?').run(id); } catch { /* no issues table (tests) */ }
    this.invalidate();
    this.log(`terminal ${sessionName(r.slug)} deleted`);
  }

  async rename(id: number, rawName: unknown): Promise<TerminalView> {
    const name = validateName(rawName);
    if (!this.row(id)) throw new TerminalError('terminal not found', 404);
    this.db.prepare('UPDATE terminals SET name = ?, updated_at = ? WHERE id = ?').run(name, now(), id);
    this.invalidate();
    return this.get(id);
  }

  /** The pinned Maintainer row always exists; its session is started when missing (if autoStart). */
  async ensureConsoleDev(): Promise<'started' | 'running' | 'skipped'> {
    const c = this.cfg.consoleDev;
    let r = this.rowBySlug(CONSOLE_DEV_SLUG);
    if (!r) {
      const t = now();
      this.db.prepare('INSERT INTO terminals (slug, name, cwd, command, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
        .run(CONSOLE_DEV_SLUG, c.name, c.cwd, c.command, t, t);
      r = this.rowBySlug(CONSOLE_DEV_SLUG)!;
    } else if (r.name !== c.name) {
      // The built-in's name comes from config (renamed "Console dev" → "Maintainer").
      this.db.prepare('UPDATE terminals SET name = ?, updated_at = ? WHERE id = ?').run(c.name, now(), r.id);
      this.invalidate();
    }
    if (!c.autoStart) return 'skipped';
    if (await this.tmux.hasSession(CONSOLE_DEV_SLUG)) return 'running';
    if (!fs.existsSync(r.cwd)) { this.log(`console dev terminal: ${tilde(r.cwd)} not found — not started`); return 'skipped'; }
    const how = await this.launch(r);
    this.invalidate();
    this.log(`console dev terminal${how === 'resumed' ? ' (Claude resumed)' : ''} ${sessionName(CONSOLE_DEV_SLUG)} started in ${tilde(r.cwd)}`);
    return 'started';
  }

  /**
   * Types one prompt line into the Maintainer terminal and presses Enter — only when its pane is alive and
   * running Claude (typing into a bare shell would execute the text). Control characters are stripped.
   */
  async sendToConsoleDev(prompt: string): Promise<void> {
    const text = oneLine(prompt);
    if (!text) throw new TerminalError('empty prompt');
    const p = (await this.tmux.panes()).get(sessionName(CONSOLE_DEV_SLUG));
    if (!p) throw new TerminalError('The Maintainer terminal isn’t running. Open Maintainer in the sidebar and press Restart, then try again.', 409);
    if (p.dead) throw new TerminalError('Claude has exited in the Maintainer terminal. Press Restart on it, then try again.', 409);
    if (!isClaudeProgram(p.command)) throw new TerminalError(`The Maintainer terminal is running ${p.command || 'something else'}, not Claude — restart it first.`, 409);
    await this.tmux.typeLine(CONSOLE_DEV_SLUG, text);
    this.invalidate();
  }

  /** Opens a Terminal.app window attached to the session. */
  async openInTerminalApp(id: number): Promise<void> {
    const r = this.row(id);
    if (!r) throw new TerminalError('terminal not found', 404);
    if (!(await this.tmux.hasSession(r.slug))) throw new TerminalError('the session isn’t running', 409);
    const bin = this.tmux.bin;
    if (!/^[\w/.-]+$/.test(bin)) throw new TerminalError('unexpected tmux path', 500);
    // slug is [a-z0-9-] (checked by sessionName), so the AppleScript string can't be broken out of.
    const script = `tell application "Terminal" to do script "${bin} attach -t ${sessionName(r.slug)}"`;
    await new Promise<void>((resolve, reject) => execFile('osascript', ['-e', script, '-e', 'tell application "Terminal" to activate'], { timeout: 10_000 },
      (err) => (err ? reject(new TerminalError(`couldn’t open Terminal.app: ${err.message}`, 500)) : resolve())));
  }

  /** Folder picker: folders of existing terminals, recent git repos under the repo roots, then the console and ~. */
  folders(): Folder[] {
    const out: Folder[] = [];
    const seen = new Set<string>();
    const add = (p: string, group: Folder['group']) => {
      if (seen.has(p) || !fs.existsSync(p)) return;
      seen.add(p);
      out.push({ path: p, label: tilde(p), group });
    };
    for (const r of [...this.rows()].sort((a, b) => b.updated_at.localeCompare(a.updated_at))) add(r.cwd, 'recent');
    const repos: { p: string; t: number }[] = [];
    for (const root of this.cfg.repoRoots) {
      let names: string[] = [];
      try { names = fs.readdirSync(root); } catch { continue; }
      for (const n of names) {
        if (n.startsWith('.')) continue;
        const p = path.join(root, n);
        try {
          if (!fs.statSync(p).isDirectory() || !fs.existsSync(path.join(p, '.git'))) continue;
          const idx = path.join(p, '.git', 'index');
          repos.push({ p, t: fs.existsSync(idx) ? fs.statSync(idx).mtimeMs : fs.statSync(p).mtimeMs });
        } catch { /* unreadable */ }
      }
    }
    for (const r of repos.sort((a, b) => b.t - a.t).slice(0, 15)) add(r.p, 'repo');
    add(this.cfg.consoleDev.cwd, 'home');
    add(this.home, 'home');
    return out;
  }
}
