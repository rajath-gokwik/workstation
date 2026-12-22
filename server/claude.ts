// Headless Claude Code runner: `claude -p --output-format stream-json --verbose`.
import { spawn as nodeSpawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import readline from 'node:readline';
import { msg } from './messages.ts';
import { parseRateLimitEvent, type ClaudeUsage } from './usage.ts';
import { checkToolList, type PolicyCheck, type ToolFlags } from './toolPolicy.ts';

export interface ChildLike {
  pid?: number;
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'close', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

export type Spawner = (bin: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) => ChildLike;

const defaultSpawner: Spawner = (bin, args, opts) =>
  nodeSpawn(bin, args, { cwd: opts.cwd, env: opts.env ? { ...process.env, ...opts.env } : process.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });

let spawner: Spawner = defaultSpawner;
/** Tests replace the process; nothing in tests may spawn the real CLI. */
export function setSpawner(s: Spawner | null): void { spawner = s ?? defaultSpawner; }

// ---- process registry: every live claude process group, so shutdown can stop and await them ----
interface Live { child: ChildLike; kill: () => void; closed: Promise<void> }
const live = new Set<Live>();

export function liveRunCount(): number { return live.size; }

/** SIGTERM every running claude process group (SIGKILL after 5s) and wait for them to exit. */
export async function stopAllRuns(timeoutMs = 8000): Promise<void> {
  const all = [...live];
  for (const l of all) l.kill();
  await Promise.race([Promise.all(all.map((l) => l.closed)), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
}

function killGroup(child: ChildLike, signal: NodeJS.Signals): void {
  try { if (child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
}

export interface ToolCall { id: string; name: string; input: unknown }

export interface RunOptions {
  bin: string;
  cwd: string;
  prompt: string;
  model: string | null;
  maxTurns: number;
  timeoutSec: number;
  resume?: string | null;
  tools: ToolFlags;
  /** MCP server config (JSON string) passed with --mcp-config, e.g. the console's own data-query server. */
  mcpConfig?: string | null;
  /** Read-only run: requires a valid init inventory that passes the exact allowlist. Default true. */
  enforcePolicy?: boolean;
  /** Seconds to wait for the init event before killing an enforced run. */
  initTimeoutSec?: number;
  onSpawn?: (pid: number | null) => void;
  onText?: (text: string) => void;
  /** Return a string to abort the run with that reason. */
  onToolUse?: (call: ToolCall) => string | void;
  onToolResult?: (id: string, isError: boolean, content: unknown) => void;
  /** Return a string to abort the run (e.g. a workbench inventory check). */
  onInit?: (tools: string[], policy: PolicyCheck) => string | void;
  /** Every parsed stream-json event, after the built-in handling (workbench rendering). */
  onEvent?: (e: Record<string, unknown>) => void;
  /** 'default' (read-only runs) or 'bypassPermissions' (workbench chats; hard-stops still apply via disallowedTools). */
  permissionMode?: 'default' | 'bypassPermissions';
  /** Appended to the system prompt (workbench preamble). */
  appendSystemPrompt?: string;
  /** Aborting kills the run's process group (the chat Stop button). */
  signal?: AbortSignal;
  /** Token-level `stream_event`s (--include-partial-messages), delivered through onEvent. */
  partialMessages?: boolean;
  /** Claude in Chrome (--chrome): only the executor's attach run, with its own exact tool list. */
  chrome?: boolean;
  /** Extra environment for this run only (e.g. MAX_MCP_OUTPUT_TOKENS for save_query's helper run). */
  env?: Record<string, string>;
  /** Extra readable directories (--add-dir): the attach run's reports folder. */
  addDirs?: string[];
}

export interface RunResult {
  ok: boolean;
  sessionId: string | null;
  /** The final `result` text (falls back to all assistant text). */
  text: string;
  costUsd: number | null;
  numTurns: number | null;
  subtype: string | null;
  usage: Pick<ClaudeUsage, 'five_hour' | 'seven_day'> | null;
  initTools: string[] | null;
  /** MCP server name → status from the init event (e.g. "connected", "needs-auth", "pending"). */
  mcpServers: Record<string, string>;
  policy: PolicyCheck | null;
  /** True when the run was refused for a tool-inventory problem (missing init, or forbidden tools). */
  policyRefused: boolean;
  timedOut: boolean;
  /** The Mac slept while it ran (its timers count awake time only): interrupted, not a failure. */
  slept: boolean;
  error: string | null;
  permissionDenials: unknown[];
}

export function buildArgs(o: RunOptions): string[] {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', o.permissionMode ?? 'default', '--max-turns', String(o.maxTurns)];
  if (o.model) args.push('--model', o.model);
  if (o.resume) args.push('--resume', o.resume);
  if (o.appendSystemPrompt) args.push('--append-system-prompt', o.appendSystemPrompt);
  if (o.partialMessages) args.push('--include-partial-messages');
  args.push('--tools', o.tools.builtins.join(','));
  if (o.tools.allowed.length) args.push('--allowedTools', ...o.tools.allowed);
  if (o.tools.disallowed.length) args.push('--disallowedTools', ...o.tools.disallowed);
  if (o.mcpConfig) args.push('--mcp-config', o.mcpConfig);
  if (o.chrome) args.push('--chrome');
  for (const d of o.addDirs ?? []) args.push('--add-dir', d);
  return args;
}

export function runClaude(o: RunOptions): Promise<RunResult> {
  const enforce = o.enforcePolicy ?? true;
  return new Promise((resolve) => {
    const res: RunResult = {
      ok: false, sessionId: null, text: '', costUsd: null, numTurns: null, subtype: null, usage: null,
      initTools: null, mcpServers: {}, policy: null, policyRefused: false, timedOut: false, slept: false, error: null, permissionDenials: [],
    };
    const t0 = Date.now();
    // A timer fires after awake time; far more wall time than that means the Mac slept under the run (#99 #105 #106).
    const sleptPast = (sec: number) => { res.slept = Date.now() - t0 > sec * 1000 + 30_000; if (res.slept) abort(msg('run.slept')); return res.slept; };
    const texts: string[] = [];
    let resultText: string | null = null;
    let stderr = '';
    let settled = false;
    let child: ChildLike;

    try {
      child = spawner(o.bin, buildArgs(o), { cwd: o.cwd, ...(o.env ? { env: o.env } : {}) });
    } catch (e) {
      res.error = `spawn failed: ${(e as Error).message}`;
      resolve(res);
      return;
    }
    o.onSpawn?.(child.pid ?? null);

    let closedResolve!: () => void;
    const entry: Live = { child, kill: () => kill(), closed: new Promise((r) => { closedResolve = r; }) };
    live.add(entry);

    let killed = false;
    function kill() {
      if (killed) return;
      killed = true;
      killGroup(child, 'SIGTERM');
      setTimeout(() => killGroup(child, 'SIGKILL'), 5000).unref();
    }
    const abort = (reason: string, policy = false) => {
      if (res.error) return;
      res.error = reason;
      res.policyRefused = policy;
      kill();
    };

    const timer = setTimeout(() => { if (sleptPast(o.timeoutSec)) return; res.timedOut = true; abort(`timed out after ${o.timeoutSec}s`); }, o.timeoutSec * 1000);
    timer.unref();
    const initTimer = enforce
      ? setTimeout(() => { if (!res.initTools && !sleptPast(o.initTimeoutSec ?? 60)) abort(`refused: no tool inventory (init) within ${o.initTimeoutSec ?? 60}s`, true); }, (o.initTimeoutSec ?? 60) * 1000)
      : null;
    initTimer?.unref();
    const onAbort = () => abort('stopped by you');
    if (o.signal?.aborted) onAbort(); else o.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (initTimer) clearTimeout(initTimer);
      o.signal?.removeEventListener('abort', onAbort);
      live.delete(entry);
      closedResolve();
      if (enforce && !res.initTools && !res.error) { res.error = 'refused: run ended without a tool inventory (init)'; res.policyRefused = true; }
      res.text = resultText ?? texts.join('\n\n');
      if (!res.error && res.subtype !== 'success') res.error = res.subtype ? `run ended: ${res.subtype}` : `claude exited without a result${stderr ? `: ${stderr.slice(-400)}` : ''}`;
      res.ok = !res.error;
      resolve(res);
    };

    child.on('error', (err) => { res.error ??= `claude failed to start: ${err.message}`; finish(); });
    child.stderr?.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });

    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      if (killed) return; // nothing after an abort counts
      let e: Record<string, unknown>;
      try { e = JSON.parse(line); } catch { return; }
      if (typeof e.session_id === 'string') res.sessionId = e.session_id;
      switch (e.type) {
        case 'system':
          if (e.subtype === 'init') {
            if (!Array.isArray(e.tools) || !e.tools.every((t) => typeof t === 'string')) {
              if (enforce) abort('refused: init event has no valid tool inventory', true);
              break;
            }
            res.initTools = e.tools as string[];
            for (const m of (e.mcp_servers as { name?: string; status?: string }[] | undefined) ?? []) if (m.name) res.mcpServers[m.name] = m.status ?? 'unknown';
            res.policy = checkToolList(res.initTools, o.tools.permitted);
            const veto = o.onInit?.(res.initTools, res.policy);
            if (veto) { abort(veto, true); break; }
            if (enforce && !res.policy.ok) abort(`refused: tools outside the read-only allowlist present (${res.policy.violations.join(', ')})`, true);
          }
          break;
        case 'assistant': {
          const content = (e.message as { content?: { type: string; text?: string; name?: string; id?: string; input?: unknown }[] })?.content ?? [];
          for (const c of content) {
            if (c.type === 'text' && c.text) { texts.push(c.text); o.onText?.(c.text); }
            if (c.type === 'tool_use') {
              if (enforce && !res.initTools) { abort('refused: tool call before any tool inventory (init)', true); return; }
              const reason = o.onToolUse?.({ id: c.id ?? '', name: c.name ?? '', input: c.input });
              if (reason) { abort(reason); return; }
            }
          }
          break;
        }
        case 'user': {
          const content = (e.message as { content?: unknown })?.content;
          if (Array.isArray(content)) {
            for (const c of content as { type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }[]) {
              if (c.type === 'tool_result' && c.tool_use_id) o.onToolResult?.(c.tool_use_id, c.is_error === true, c.content);
            }
          }
          break;
        }
        case 'rate_limit_event': {
          const u = parseRateLimitEvent(e);
          if (u) res.usage = { five_hour: u.five_hour ?? res.usage?.five_hour ?? null, seven_day: u.seven_day ?? res.usage?.seven_day ?? null };
          break;
        }
        case 'result':
          res.subtype = (e.subtype as string) ?? null;
          if (e.is_error && res.subtype === 'success') res.subtype = 'error';
          if (typeof e.result === 'string') resultText = e.result;
          if (typeof e.total_cost_usd === 'number') res.costUsd = e.total_cost_usd;
          if (typeof e.num_turns === 'number') res.numTurns = e.num_turns;
          if (Array.isArray(e.permission_denials)) res.permissionDenials = e.permission_denials;
          break;
      }
      o.onEvent?.(e);
    });

    // Finish once both the process has exited and every stdout line was handled.
    let pending = 2;
    const done = () => { if (--pending === 0) finish(); };
    rl.on('close', done);
    child.on('close', done);

    child.stdin?.on('error', () => { /* child exited early */ });
    child.stdin?.end(o.prompt);
  });
}
