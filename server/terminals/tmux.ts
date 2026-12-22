// tmux wrapper. Every call goes through `execFile` with an argv array (never a shell string), and every
// target uses tmux's exact-match form (`=ws-x` / `=ws-x:`) so `ws-a` can never hit `ws-ab`.
import { execFile } from 'node:child_process';
import fs from 'node:fs';

export interface ExecResult { code: number; stdout: string; stderr: string }
export type TmuxExec = (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<ExecResult>;

const realExec: TmuxExec = (bin, args, env) => new Promise((resolve) => {
  execFile(bin, args, { env, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && code !== 0 && !stderr ? err.message : '')) });
  });
});

let exec: TmuxExec = realExec;
/** Tests replace tmux; nothing in tests may run the real binary. */
export function setTmuxExec(e: TmuxExec | null): void { exec = e ?? realExec; }

export const SESSION_PREFIX = 'ws-';
export const CONSOLE_DEV_SLUG = 'console-dev';
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export type CommandKind = 'claude-bypass' | 'claude' | 'shell';
export const COMMAND_KINDS: CommandKind[] = ['claude-bypass', 'claude', 'shell'];
export const COMMAND_LABEL: Record<CommandKind, string> = {
  'claude-bypass': 'claude --dangerously-skip-permissions',
  claude: 'claude',
  shell: 'shell',
};

export class TerminalError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** "BXGY side cart!" → "bxgy-side-cart". Empty when nothing usable is left. */
export function slugify(name: string): string {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

export const isSlug = (s: string) => SLUG_RE.test(s);

export function sessionName(slug: string): string {
  if (!isSlug(slug)) throw new TerminalError(`bad terminal slug: ${JSON.stringify(slug)}`);
  return SESSION_PREFIX + slug;
}

/** Exact-match session target (`=ws-x`) for has-session / kill-session / attach. */
export const sessionTarget = (slug: string) => `=${sessionName(slug)}`;
/** Exact-match pane target (`=ws-x:`, the session's current window) for options, capture and send-keys. */
export const paneTarget = (slug: string) => `=${sessionName(slug)}:`;

export function validateName(raw: unknown): string {
  if (typeof raw !== 'string') throw new TerminalError('name is required');
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name) throw new TerminalError('name is required');
  if (name.length > 60) throw new TerminalError('name is too long (60 characters max)');
  if (!slugify(name)) throw new TerminalError('name needs at least one letter or digit');
  return name;
}

/** A free slug for `name`: the plain slug, else slug-2, slug-3… The console dev slug is reserved. */
export function uniqueSlug(name: string, taken: Set<string>): string {
  const base = slugify(name).slice(0, 36).replace(/-+$/, '');
  if (!base) throw new TerminalError('name needs at least one letter or digit');
  const reserved = (s: string) => taken.has(s) || s === CONSOLE_DEV_SLUG;
  if (!reserved(base)) return base;
  for (let i = 2; i < 1000; i++) if (!reserved(`${base}-${i}`)) return `${base}-${i}`;
  throw new TerminalError('too many terminals with this name');
}

/** The user's login shell if it looks like a plain absolute path, else zsh. */
export function loginShell(env: NodeJS.ProcessEnv = process.env): string {
  const s = env.SHELL ?? '';
  return /^\/[\w/.-]+$/.test(s) ? s : '/bin/zsh';
}

/** How a Claude session starts: with a known id (new) or resuming it, plus the console's settings/MCP files. */
export interface ClaudeLaunch {
  sessionId: string;
  resume: boolean;
  settings?: string | null;
  mcpConfig?: string | null;
  /** The first prompt is passed in the OC_PROMPT environment variable (never through the shell string). */
  prompt?: boolean;
  /** The console's standing instructions, appended to the system prompt from OC_SYSTEM (not shown as a message). */
  system?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_PATH = /^\/[\w/.@-]+$/;

function claudeArgs(launch: ClaudeLaunch | undefined): string {
  if (!launch) return '';
  if (!UUID_RE.test(launch.sessionId)) throw new TerminalError('bad Claude session id');
  for (const p of [launch.settings, launch.mcpConfig]) if (p && !SAFE_PATH.test(p)) throw new TerminalError(`unsafe path: ${p}`);
  return [
    launch.resume ? `--resume ${launch.sessionId}` : `--session-id ${launch.sessionId}`,
    launch.settings ? `--settings ${launch.settings}` : '',
    launch.system ? '--append-system-prompt "$OC_SYSTEM"' : '',
    launch.mcpConfig ? `--mcp-config ${launch.mcpConfig}` : '',
    // --mcp-config takes several values and would swallow the prompt: `--` ends the options first.
    launch.prompt ? '-- "$OC_PROMPT"' : '',
  ].filter(Boolean).map((a) => ` ${a}`).join('');
}

/**
 * The program tmux runs in the new session, as argv. Claude runs through an interactive login shell so it gets
 * the same PATH/aliases as in Terminal.app; `exec` makes claude the pane's process (send-keys checks it).
 * Everything spliced into the shell string is validated (uuid, plain absolute paths); the prompt travels in an
 * environment variable expanded inside double quotes, so it is never parsed by the shell.
 */
export function commandArgv(kind: CommandKind, shell: string, launch?: ClaudeLaunch): string[] {
  switch (kind) {
    case 'claude-bypass': return [shell, '-lic', `exec claude --dangerously-skip-permissions${claudeArgs(launch)}`];
    case 'claude': return [shell, '-lic', `exec claude${claudeArgs(launch)}`];
    case 'shell': return [shell, '-l'];
    default: throw new TerminalError(`unknown command: ${String(kind)}`);
  }
}

/**
 * One tmux invocation (`;` as its own argv element chains commands): create the session detached, then
 * per-session options — no status bar (the page has its own header), mouse on (wheel scrolls tmux history,
 * drag copies via OSC 52), and keep the pane after its program exits so the last output stays readable.
 */
export function newSessionArgs(slug: string, cwd: string, kind: CommandKind, shell: string, launch?: ClaudeLaunch, env: Record<string, string> = {}): string[] {
  const name = sessionName(slug);
  const t = paneTarget(slug);
  const envArgs = Object.entries(env).flatMap(([k, v]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new TerminalError(`bad env name: ${k}`);
    return ['-e', `${k}=${v}`];
  });
  return [
    'new-session', '-d', '-s', name, '-x', '200', '-y', '50', '-c', cwd, ...envArgs, ...commandArgv(kind, shell, launch),
    ';', 'set-option', '-t', t, 'status', 'off',
    ';', 'set-option', '-t', t, 'mouse', 'on',
    ';', 'set-option', '-w', '-t', t, 'remain-on-exit', 'on',
    // A mouse-drag copy also goes to the Mac clipboard directly: OSC 52 alone needs the outer terminal's help, and
    // Terminal.app (tmux attach from "Copy attach") ignores it, so copying there silently did nothing (30 Nov).
    ';', 'set-option', '-s', 'copy-command', 'pbcopy',
  ];
}

export const attachArgs = (slug: string) => ['-u', 'attach-session', '-t', sessionTarget(slug)];

/** What a person types to attach from any terminal. */
export const attachCommand = (slug: string) => `tmux attach -t ${sessionName(slug)}`;

export interface PaneInfo { session: string; activity: number; dead: boolean; command: string; attached: number }

export const PANES_FORMAT = '#{session_name}\t#{window_activity}\t#{pane_dead}\t#{pane_current_command}\t#{session_attached}';

/** Parses `list-panes -a -F PANES_FORMAT`; keeps the first pane of each ws-* session. */
export function parsePanes(stdout: string): Map<string, PaneInfo> {
  const out = new Map<string, PaneInfo>();
  for (const line of stdout.split('\n')) {
    const [session, activity, dead, command, attached] = line.split('\t');
    if (!session?.startsWith(SESSION_PREFIX) || out.has(session) || activity === undefined) continue;
    out.set(session, { session, activity: Number(activity) || 0, dead: dead === '1', command: command ?? '', attached: Number(attached) || 0 });
  }
  return out;
}

/** "no server running" / "can't find session" mean "not there", not an error. */
export const isAbsent = (r: ExecResult) => /no server running|can't find session|no such session|error connecting to/i.test(r.stderr);

// Lines that are terminal chrome rather than content: box borders, Claude Code's input box and status hints.
const CHROME = [
  /^[\s─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═║╔╗╚╝▔▁]*$/,
  /^[\s│]*>[\s│]*$/,
  /bypass permissions|\? for shortcuts|esc to interrupt|shift\+tab to cycle|auto-accept edits/i,
  /^Pane is dead/,
];

export type ClaudeScreen = 'working' | 'asking' | 'idle';

/** What Claude Code's screen shows: a question waiting for a keypress, a step in progress, or the prompt. */
export function screenState(capture: string): ClaudeScreen {
  const lines = capture.split('\n').filter((l) => l.trim());
  const tail = lines.slice(-40).join('\n');
  if (isAsking(lines.slice(-20))) return 'asking';
  if (/esc to interrupt/i.test(tail)) return 'working';
  return 'idle';
}

const QUESTION = /Do you want to proceed\?|Do you want to (make this edit|create|allow)|Yes, I trust this folder/i;
const FIRST_CHOICE = /^\s*[│┃]?\s*(❯\s*)?1\.\s+Yes/;

/**
 * A real permission prompt: the question near the bottom with its numbered choices right under it ("❯ 1. Yes"), or an
 * "enter to confirm/select · esc to cancel" footer (a trust prompt, a question dialog) as the last lines. The same words quoted in output higher up (a doc, a log,
 * a grep — 30 Nov the Maintainer printed the Guide's "Do you want to proceed?" line) are not a prompt.
 */
function isAsking(last: string[]): boolean {
  if (last.slice(-4).some((l) => /enter to (confirm|select) · esc to cancel/i.test(l))) return true;
  for (let i = last.length - 1; i >= 0; i--) {
    if (!QUESTION.test(last[i])) continue;
    return last.slice(i, i + 5).some((l) => FIRST_CHOICE.test(l));
  }
  return false;
}

/** The last line of a pane capture that says something (for the list). */
export function lastMeaningfulLine(capture: string): string {
  const lines = capture.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].replace(/[│┃]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!l || CHROME.some((re) => re.test(l))) continue;
    return l.slice(0, 160);
  }
  return '';
}

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    // The console runs under `npm start` (NODE_ENV=production, npm_*): never leak that into your shells.
    if (k === 'NODE_ENV' || k.startsWith('npm_') || k.startsWith('ONCALL_') || k === 'INIT_CWD' || k === 'TMUX' || k === 'TMUX_PANE') continue;
    env[k] = v;
  }
  if (!/utf-?8/i.test(`${env.LC_ALL ?? ''}${env.LC_CTYPE ?? ''}${env.LANG ?? ''}`)) env.LANG = 'en_US.UTF-8';
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

export function resolveTmuxBin(configured?: string | null): string {
  if (configured) return configured;
  for (const p of ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']) if (fs.existsSync(p)) return p;
  return 'tmux';
}

export class Tmux {
  readonly env = sanitizedEnv();
  constructor(readonly bin: string) {}

  run(args: string[]): Promise<ExecResult> { return exec(this.bin, args, this.env); }

  private async must(args: string[], what: string): Promise<ExecResult> {
    const r = await this.run(args);
    if (r.code !== 0) throw new TerminalError(`tmux ${what} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`, 500);
    return r;
  }

  async hasSession(slug: string): Promise<boolean> {
    return (await this.run(['has-session', '-t', sessionTarget(slug)])).code === 0;
  }

  async panes(): Promise<Map<string, PaneInfo>> {
    const r = await this.run(['list-panes', '-a', '-F', PANES_FORMAT]);
    if (r.code !== 0) {
      if (isAbsent(r)) return new Map();
      throw new TerminalError(`tmux list-panes failed: ${r.stderr.trim()}`, 500);
    }
    return parsePanes(r.stdout);
  }

  async create(slug: string, cwd: string, kind: CommandKind, launch?: ClaudeLaunch, env: Record<string, string> = {}): Promise<void> {
    await this.must(newSessionArgs(slug, cwd, kind, loginShell(this.env), launch, env), 'new-session');
  }

  /** Presses keys by name (Escape, Enter, Down, "1"…), each its own argv element. */
  async keys(slug: string, ...names: string[]): Promise<void> {
    for (const k of names) {
      if (!/^[\w-]{1,12}$/.test(k)) throw new TerminalError(`bad key name: ${k}`);
      await this.must(['send-keys', '-t', paneTarget(slug), k], 'send-keys');
    }
  }

  /**
   * Pastes multi-line `text` as one bracketed paste (Claude Code reads it as one message), then presses Enter.
   * The text goes into a tmux buffer as one argv element; no shell ever sees it.
   */
  async paste(slug: string, text: string, pauseMs = 400): Promise<void> {
    const buf = `${SESSION_PREFIX}${slug}`.slice(0, 40);
    await this.must(['set-buffer', '-b', buf, '--', text], 'set-buffer');
    await this.must(['paste-buffer', '-d', '-p', '-b', buf, '-t', paneTarget(slug)], 'paste-buffer');
    if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
    await this.must(['send-keys', '-t', paneTarget(slug), 'Enter'], 'send-keys');
  }

  async kill(slug: string): Promise<void> {
    const r = await this.run(['kill-session', '-t', sessionTarget(slug)]);
    if (r.code !== 0 && !isAbsent(r)) throw new TerminalError(`tmux kill-session failed: ${r.stderr.trim()}`, 500);
  }

  async capture(slug: string): Promise<string> {
    const r = await this.run(['capture-pane', '-p', '-J', '-t', paneTarget(slug)]);
    return r.code === 0 ? r.stdout : '';
  }

  /**
   * Types `text` into the pane literally (`-l`: no key-name lookup; `--`: text can't be read as a flag), then
   * presses Enter as a separate call. The text travels as one argv element; it is never seen by a shell.
   */
  async typeLine(slug: string, text: string, pauseMs = 400): Promise<void> {
    await this.must(['send-keys', '-t', paneTarget(slug), '-l', '--', text], 'send-keys');
    if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs)); // let the TUI finish taking the paste before Enter
    await this.must(['send-keys', '-t', paneTarget(slug), 'Enter'], 'send-keys');
  }
}

/** Removes control characters (incl. newlines, ESC, DEL, C1) so typed text is one inert line. */
export function oneLine(text: string, max = 2000): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
