import fs from 'node:fs';
import path from 'node:path';
import { runClaude, type RunOptions, type RunResult, type ToolCall } from './claude.ts';
import type { Config, RunLimits } from './config.ts';
import { bus } from './events.ts';
import { msg } from './messages.ts';
import type { Store } from './store.ts';
import { DENIED_TOOLS, READ_ONLY_FLAGS, type ToolFlags } from './toolPolicy.ts';
import type { ClaudeUsage } from './usage.ts';

export interface PolicyState {
  status: 'unknown' | 'checking' | 'ok' | 'failed';
  reason: string | null;
  violations: string[];
  toolCount: number;
  checkedAt: string | null;
  /** Tools this check found on neither list and now denies, said in a banner until the next check. */
  note?: string | null;
}

export const initialPolicy = (): PolicyState => ({ status: 'unknown', reason: null, violations: [], toolCount: 0, checkedAt: null });

export interface Ctx {
  store: Store;
  config: Config;
  dataDir: string;
  agentCwd: string;
  policy: PolicyState;
  /** Unique per server start; written on investigation leases. */
  instanceId: string;
  /** Set on shutdown: interrupted work is left for startup recovery instead of being marked failed. */
  shuttingDown?: boolean;
  log: (msg: string) => void;
}

export interface AgentRunOptions {
  kind: 'collector' | 'executor' | 'check' | 'data' | 'sleep' | 'twin' | 'ask';
  owner?: { type: 'issue'; id: number };
  prompt: string;
  limits: RunLimits;
  tools: ToolFlags;
  resume?: string | null;
  mcpConfig?: string | null;
  /** Executor runs carry one write tool on purpose and are not inventory-checked. */
  readOnly?: boolean;
  /** Check the init inventory against tools.permitted (default: readOnly). A refusal only fails the global policy for read-only runs. */
  enforce?: boolean;
  onRunId?: (runId: number) => void;
  onText?: (t: string) => void;
  onToolUse?: (call: ToolCall) => string | void;
  onToolResult?: (id: string, isError: boolean, content: unknown) => void;
  /** Working directory (default ctx.agentCwd); workbench chats run in their chosen folder. */
  cwd?: string;
  permissionMode?: RunOptions['permissionMode'];
  appendSystemPrompt?: string;
  onInit?: RunOptions['onInit'];
  onEvent?: RunOptions['onEvent'];
  signal?: AbortSignal;
  partialMessages?: boolean;
  chrome?: boolean;
  addDirs?: string[];
  env?: Record<string, string>;
}

/** Read-only runs are refused unless the startup tool check passed (and nothing has failed since). */
export function policyBlock(ctx: Ctx): string | null {
  switch (ctx.policy.status) {
    case 'ok': return null;
    case 'failed': return `Tool policy failed (${ctx.policy.reason ?? 'unknown'}) — fix it, then re-run the tool check.`;
    case 'checking': return 'The startup tool check is still running — try again in a few seconds.';
    default: return 'The tool check has not passed yet — run it first.';
  }
}

function failPolicy(ctx: Ctx, reason: string, violations: string[] = [], toolCount = 0): void {
  ctx.policy = { status: 'failed', reason, violations, toolCount, checkedAt: new Date().toISOString() };
  ctx.log(`TOOL POLICY FAILED: ${reason}. Investigation, Ask, Chat and collector runs are refused until the tool check passes again.`);
  bus.publish({ type: 'status' });
}

/** Runs claude, records the run, its usage delta and (for read-only runs) the tool policy result. */
export async function agentRun(ctx: Ctx, o: AgentRunOptions): Promise<RunResult> {
  const readOnly = o.readOnly ?? true;
  const before = ctx.store.getMeta<ClaudeUsage>('usage');
  const runId = ctx.store.startRun({
    kind: o.kind, owner_type: o.owner?.type ?? null, owner_id: o.owner?.id ?? null, instance_id: ctx.instanceId,
    five_hour_before: before?.five_hour?.utilization ?? null, seven_day_before: before?.seven_day?.utilization ?? null,
  });
  o.onRunId?.(runId);
  const res = await runClaude({
    bin: ctx.config.claudeBin, cwd: o.cwd ?? ctx.agentCwd, prompt: o.prompt, model: o.limits.model, maxTurns: o.limits.maxTurns,
    timeoutSec: o.limits.timeoutSec, resume: o.resume, tools: { ...o.tools, disallowed: [...o.tools.disallowed, ...learnedDenied(ctx.dataDir)] }, mcpConfig: o.mcpConfig, enforcePolicy: o.enforce ?? readOnly,
    initTimeoutSec: ctx.config.policy.initTimeoutSec,
    onSpawn: (pid) => ctx.store.setRunPid(runId, pid),
    onText: o.onText, onToolUse: o.onToolUse, onToolResult: o.onToolResult,
    permissionMode: o.permissionMode, appendSystemPrompt: o.appendSystemPrompt, onInit: o.onInit, onEvent: o.onEvent, signal: o.signal, partialMessages: o.partialMessages,
    chrome: o.chrome, addDirs: o.addDirs, env: o.env,
  });
  if (readOnly && res.policyRefused && !ctx.shuttingDown && o.kind !== 'check') failPolicy(ctx, res.error ?? 'refused', res.policy?.violations ?? [], res.policy?.toolCount ?? 0);
  if (res.usage) {
    ctx.store.setMeta('usage', { five_hour: res.usage.five_hour ?? before?.five_hour ?? null, seven_day: res.usage.seven_day ?? before?.seven_day ?? null, updatedAt: new Date().toISOString() } satisfies ClaudeUsage);
  }
  ctx.store.endRun(runId, {
    status: ctx.shuttingDown || res.slept ? 'interrupted' : res.ok ? 'ok' : res.timedOut ? 'timeout' : 'error', session_id: res.sessionId, cost_usd: res.costUsd, num_turns: res.numTurns,
    // Only count a delta when we have a "before" from an earlier run.
    five_hour_after: before?.five_hour ? res.usage?.five_hour?.utilization ?? null : null,
    seven_day_after: before?.seven_day ? res.usage?.seven_day?.utilization ?? null : null,
    error: res.error,
  });
  if (!res.ok) ctx.log(`${o.kind} run ${runId} failed: ${res.error}`);
  bus.publish({ type: 'status' });
  return res;
}

/**
 * Tiny init-only check: resolves the read-only tool inventory without doing any work. The only way
 * the policy becomes `ok` — at startup, and again (on request) after a failure.
 */
/** Tools the check found on neither list: denied in every run from then on (data/tool-denied.json). */
function learnedDenied(dataDir: string): string[] {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'tool-denied.json'), 'utf8')) as string[]; } catch { return []; }
}

export async function startupPolicyCheck(ctx: Ctx, denied: string[] | null = null): Promise<void> {
  ctx.policy = { ...ctx.policy, status: 'checking' };
  bus.publish({ type: 'status' });
  const res = await agentRun(ctx, { kind: 'check', prompt: 'Reply with exactly: ok', limits: ctx.config.runs.check, tools: READ_ONLY_FLAGS });
  if (res.initTools && res.policy?.ok && !res.policyRefused) {
    ctx.policy = { status: 'ok', reason: null, violations: [], toolCount: res.policy.toolCount, checkedAt: new Date().toISOString(), note: denied ? msg('policy.newlyDenied', { tools: denied.join(', ') }) : null };
    fs.writeFileSync(path.join(ctx.dataDir, 'tool-list.json'), JSON.stringify(res.initTools, null, 2) + '\n', { mode: 0o600 });
    ctx.log(`tool policy ok: ${res.policy.toolCount} tools, all on the read-only allowlist (list in data/tool-list.json)`);
    bus.publish({ type: 'status' });
    return;
  }
  // A new connector tool on neither list (763b469): deny it in every run and check again, once.
  const v = res.policy?.violations ?? [];
  if (!denied && v.length && !v.some((t) => DENIED_TOOLS.includes(t))) {
    fs.writeFileSync(path.join(ctx.dataDir, 'tool-denied.json'), JSON.stringify([...learnedDenied(ctx.dataDir), ...v], null, 2) + '\n', { mode: 0o600 });
    ctx.log(`tool check: ${v.join(', ')} on neither list, now denied in every run; checking again`);
    return startupPolicyCheck(ctx, v);
  }
  failPolicy(ctx, res.error ?? 'tool check did not resolve an inventory', v);
}

/** A window's utilisation, or null once its reset time has passed (the stored value is stale). */
export function current(w: { utilization: number; resetsAt: number | null } | null | undefined): number | null {
  if (!w) return null;
  if (w.resetsAt && w.resetsAt * 1000 < Date.now()) return null;
  return w.utilization;
}

/** Why automatic work should stop now, or null. */
export function guardReason(ctx: Ctx): string | null {
  const u = ctx.store.getMeta<ClaudeUsage>('usage');
  const g = ctx.config.guards;
  const five = current(u?.five_hour);
  if (five != null && five >= g.fiveHourPauseAt) return `Claude 5-hour usage is at ${Math.round(five * 100)}% (pause at ${Math.round(g.fiveHourPauseAt * 100)}%).`;
  const share = ctx.store.consoleSevenDayShare();
  if (share > g.consoleSevenDayShareMax) return `The console has used ${Math.round(share * 100)}% of the 7-day window (limit ${Math.round(g.consoleSevenDayShareMax * 100)}%).`;
  return null;
}
