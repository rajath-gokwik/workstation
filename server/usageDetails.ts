// Usage panel (#133): the plan from ~/.claude.json and exact token usage from the local Claude Code transcripts
// (~/.claude/projects/**/*.jsonl, subagents included), priced at API list rates ("if billed by API": he is on a plan).
// Files are streamed and cached by path + size/mtime; an appended file is read from where the last read stopped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { getProjectsRoot } from './sessions/transcript.ts';

/** $ per million tokens, from the claude-api skill (cached 2026-11-03). Cache writes: 5-minute 1.25×, 1-hour 2× input. */
export const PRICES_AS_OF = '2026-11-03';
const PRICES: [RegExp, { in: number; out: number; read: number }][] = [
  [/fable-5-2|mythos-5-2/, { in: 8, out: 40, read: 0.2 }],
  [/fable-5-1|mythos-5-1/, { in: 10, out: 50, read: 0.25 }],
  [/fable-5|mythos-5/, { in: 10, out: 50, read: 1 }],
  [/opus-5-5/, { in: 4, out: 20, read: 0.2 }],
  [/opus-(5|4)/, { in: 5, out: 25, read: 0.5 }],
  [/sonnet-5-5/, { in: 2, out: 10, read: 0.1 }],
  [/sonnet-5/, { in: 2, out: 10, read: 0.2 }],
  [/sonnet-4/, { in: 3, out: 15, read: 0.3 }],
  [/haiku-5-5/, { in: 0.1, out: 0.5, read: 0.01 }],
  [/haiku-4/, { in: 1, out: 5, read: 0.1 }],
];

/** One API response: tokens by kind. */
export interface Msg { id: string; at: number; model: string; session: string; in: number; out: number; w5: number; w1: number; read: number; fast: boolean }

export function costOf(m: Msg): number | null {
  const p = PRICES.find(([re]) => re.test(m.model))?.[1];
  if (!p) return null;
  const usd = (m.in * p.in + m.w5 * p.in * 1.25 + m.w1 * p.in * 2 + m.read * p.read + m.out * p.out) / 1e6;
  return m.fast ? usd * 2 : usd;
}

/** The assistant message on one transcript line, or null. Lines repeat a message per content block: callers dedupe by id. */
export function parseLine(line: string, session: string): Msg | null {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return null;
  let e: { type?: string; timestamp?: string; sessionId?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
  try { e = JSON.parse(line); } catch { return null; }
  const m = e.message;
  const u = m?.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number;
    cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }; speed?: string } | undefined;
  if (e.type !== 'assistant' || !m?.id || !u || !m.model || m.model === '<synthetic>' || !e.timestamp) return null;
  const w1 = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return {
    id: m.id, at: Date.parse(e.timestamp), model: m.model, session: e.sessionId ?? session,
    in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, read: u.cache_read_input_tokens ?? 0,
    w1, w5: (u.cache_creation_input_tokens ?? 0) - w1, fast: u.speed === 'fast',
  };
}

interface FileCache { size: number; mtimeMs: number; msgs: Msg[] }
const DAY = 86_400_000;

/** Every *.jsonl under root changed in the last `days` days. */
function transcriptFiles(root: string, since: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of ents) {
      const p = path.join(dir, d.name);
      if (d.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (d.isFile() && d.name.endsWith('.jsonl')) { try { if (fs.statSync(p).mtimeMs >= since) out.push(p); } catch { /* gone */ } }
    }
  };
  walk(root, 0);
  return out;
}

async function readFrom(file: string, start: number, session: string, into: Msg[]): Promise<void> {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { start, encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) { const m = parseLine(line, session); if (m) into.push(m); }
}

export class TranscriptUsage {
  private files = new Map<string, FileCache>();
  private scanning: Promise<void> | null = null;
  scannedAt = 0;
  constructor(private root = () => getProjectsRoot(), private days = 31) {}

  /** Re-reads what changed since the last scan (one at a time; streaming, so the event loop stays free). */
  scan(): Promise<void> {
    this.scanning ??= (async () => {
      const since = Date.now() - this.days * DAY;
      const seen = new Set<string>();
      for (const f of transcriptFiles(this.root(), since)) {
        seen.add(f);
        let st: fs.Stats;
        try { st = fs.statSync(f); } catch { continue; }
        const old = this.files.get(f);
        if (old && old.size === st.size && old.mtimeMs === st.mtimeMs) continue;
        // The session a subagent file belongs to is its parent folder; a main transcript is named by its session id.
        const session = path.basename(f).startsWith('agent-') ? path.basename(path.dirname(path.dirname(f))) : path.basename(f, '.jsonl');
        const grown = old && st.size > old.size;
        const msgs = grown ? old.msgs : [];
        try { await readFrom(f, grown ? old.size : 0, session, msgs); } catch { continue; }
        this.files.set(f, { size: st.size, mtimeMs: st.mtimeMs, msgs });
      }
      for (const f of this.files.keys()) if (!seen.has(f)) this.files.delete(f);
      this.scannedAt = Date.now();
    })().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  get busy(): boolean { return this.scanning !== null; }

  /** Each API response once (the same message can sit in a resumed or forked transcript too). */
  messages(): Msg[] {
    const by = new Map<string, Msg>();
    for (const c of this.files.values()) for (const m of c.msgs) if (!by.has(m.id)) by.set(m.id, m);
    return [...by.values()];
  }
}

export interface Tally { in: number; out: number; write: number; read: number; total: number; cost: number; unpriced: number }
const zero = (): Tally => ({ in: 0, out: 0, write: 0, read: 0, total: 0, cost: 0, unpriced: 0 });
function add(t: Tally, m: Msg): void {
  t.in += m.in; t.out += m.out; t.write += m.w5 + m.w1; t.read += m.read;
  t.total += m.in + m.out + m.w5 + m.w1 + m.read;
  const c = costOf(m);
  if (c == null) t.unpriced += 1; else t.cost += c;
}

const localDay = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** claude-opus-5-5 → Opus 5.5 */
export const modelLabel = (id: string) => id.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/^(\w)(\w*)-(\d+)(?:-(\d+))?$/, (_, a, b, x, y) => `${a.toUpperCase()}${b} ${x}${y ? `.${y}` : ''}`);

export type Range = 'today' | '7d' | '30d';
export interface Breakdown { totals: Tally; models: (Tally & { model: string })[]; sessions: (Tally & { name: string; workstation: boolean })[] }
export interface UsageSummary { ranges: Record<Range, Breakdown>; daily: { day: string; total: number; cost: number }[] }

/** Today / 7 days / 30 days, by model and by session (Workstation names where known), and 30 daily points. */
export function summarize(msgs: Msg[], names: Map<string, string>, now = Date.now()): UsageSummary {
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const starts: Record<Range, number> = { today: today.getTime(), '7d': today.getTime() - 6 * DAY, '30d': today.getTime() - 29 * DAY };
  const daily = Array.from({ length: 30 }, (_, i) => ({ day: localDay(starts['30d'] + i * DAY + DAY / 2), total: 0, cost: 0 }));
  const dayIx = new Map(daily.map((d, i) => [d.day, i]));
  const ranges = {} as Record<Range, Breakdown>;
  for (const r of Object.keys(starts) as Range[]) {
    const totals = zero(); const models = new Map<string, Tally>(); const sessions = new Map<string, Tally & { workstation: boolean }>();
    for (const m of msgs) {
      if (m.at < starts[r] || m.at > now) continue;
      add(totals, m);
      const label = modelLabel(m.model);
      if (!models.has(label)) models.set(label, zero());
      add(models.get(label)!, m);
      const name = names.get(m.session);
      const key = name ?? 'Other Claude Code';
      if (!sessions.has(key)) sessions.set(key, { ...zero(), workstation: !!name });
      add(sessions.get(key)!, m);
    }
    ranges[r] = {
      totals,
      models: [...models].map(([model, t]) => ({ model, ...t })).sort((a, b) => b.cost - a.cost),
      sessions: [...sessions].map(([name, t]) => ({ name, ...t })).sort((a, b) => b.cost - a.cost),
    };
  }
  for (const m of msgs) {
    const i = dayIx.get(localDay(m.at));
    if (i == null) continue;
    daily[i].total += m.in + m.out + m.w5 + m.w1 + m.read;
    daily[i].cost += costOf(m) ?? 0;
  }
  return { ranges, daily };
}

let claudeJson = path.join(os.homedir(), '.claude.json');
export function setClaudeJsonPath(p: string): void { claudeJson = p; }

export interface Plan { name: string | null; limits: string | null; extraUsage: string | null }
const TYPE: Record<string, string> = { claude_team: 'Team', claude_enterprise: 'Enterprise', claude_max: 'Max', claude_pro: 'Pro' };

/** The plan, from the signed-in account in ~/.claude.json: only these fields, never the email or organization name. */
export function readPlan(file = claudeJson): Plan | null {
  let a: Record<string, unknown> | undefined; let disabled: unknown;
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); a = j.oauthAccount; disabled = j.cachedExtraUsageDisabledReason; } catch { return null; }
  if (!a) return null;
  const type = typeof a.organizationType === 'string' ? (TYPE[a.organizationType] ?? a.organizationType.replace(/^claude_/, '')) : null;
  const tier = typeof a.userRateLimitTier === 'string' ? /max_(\d+)x/.exec(a.userRateLimitTier) : null;
  return {
    name: type ? `Claude ${type}` : null,
    limits: tier ? `Max ${tier[1]}× limits` : null,
    extraUsage: a.hasExtraUsageEnabled === true ? (typeof disabled === 'string' ? `Extra usage: ${disabled.replace(/_/g, ' ')}` : 'Extra usage on') : 'Extra usage off',
  };
}
