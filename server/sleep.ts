// The Scribe (code name: sleep): once a night (02:00–06:00 local), read the day's Claude Code transcripts. Haiku pulls
// facts and working rules out of each (at most MAX_TRANSCRIPTS a night), then one Opus run merges them with his own
// corrections and the day's auto-memories, against the current facts, topics and skill files. Every lesson goes to one
// place: what is true → a fact (new, or replacing the one it corrects; a fact no longer true is retired), how to work →
// one change to a skill (replacing the line it updates, never a second copy). It also says what each session it read
// was about, adds or changes topics, and settles topic ids sessions made up. Skill changes become proposals that Atlas's
// autopilot applies (with Undo), except one flagged with a check, which waits on the Atlas page.
// The runs have no write tools; the server writes their JSON answers.
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Atlas, TopicDef } from './atlas.ts';
import { topicId, type Brain } from './brain.ts';
import { findCorrections } from './corrections.ts';
import { redact } from './feedback/redact.ts';
import { msg } from './messages.ts';
import { untrusted } from './prompts.ts';
import { agentRun, guardReason, policyBlock, type Ctx } from './runs.ts';
import { getProjectsRoot } from './sessions/transcript.ts';
import { DENIED_TOOLS, type ToolFlags } from './toolPolicy.ts';

export const MAX_TRANSCRIPTS = 12;
const MAX_CHARS = 30_000;
const LAST = 'sleep:last';
const NO_TOOLS: ToolFlags = { builtins: [], allowed: [], disallowed: DENIED_TOOLS };
const READ_TOOLS: ToolFlags = { builtins: ['Read', 'Grep', 'Glob'], allowed: [], disallowed: DENIED_TOOLS };

export interface Proposal { id: number; at: string; target: string; change: string; why: string; quote: string; kind: 'change' | 'gap'; status: 'open' | 'accepted' | 'skipped'; after: string; replaces: string; verify: string }
export interface Digest { file: string; users: number; text: string }
/** What the last night's run did (the crew line on Atlas). */
export interface NightSummary { at: string; facts: number; replaced: number; retired: number; topics: number; skill: number; sessions: number }

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => String(c.text)).join(' ') : '';

/** One transcript as "U:/A:" lines from `sinceMs` on (typed text and Claude's text only; tool calls and results left out), keeping the end. */
export function digest(file: string, sinceMs: number): Digest {
  const lines: string[] = [];
  let users = 0;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!raw.includes('"type":"user"') && !raw.includes('"type":"assistant"')) continue;
    let d: { type?: string; timestamp?: string; isMeta?: boolean; message?: { content?: unknown } };
    try { d = JSON.parse(raw); } catch { continue; }
    if (d.isMeta || !d.timestamp || Date.parse(d.timestamp) < sinceMs) continue;
    const t = textOf(d.message?.content).trim();
    if (!t || t.startsWith('<')) continue;
    if (d.type === 'user') users++;
    lines.push(`${d.type === 'user' ? 'U' : 'A'}: ${t.slice(0, 600)}`);
  }
  return { file, users, text: lines.join('\n').slice(-MAX_CHARS) };
}

/** The day's busiest transcripts (most typed messages), skipping the headless runs' own folder. */
export function pickTranscripts(sinceMs: number, skipFolder: string): Digest[] {
  const root = getProjectsRoot();
  const out: Digest[] = [];
  for (const folder of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    if (folder === skipFolder) continue;
    const dir = path.join(root, folder);
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(dir, f);
      try { if (fs.statSync(file).mtimeMs < sinceMs) continue; } catch { continue; }
      const d = digest(file, sinceMs);
      if (d.users >= 3) out.push(d);
    }
  }
  return out.sort((a, b) => b.users - a.users).slice(0, MAX_TRANSCRIPTS);
}

/** The first {...} in a run's answer. */
export function jsonOf(text: string): Record<string, unknown> | null {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(text.slice(a, b + 1)); } catch { return null; }
}

const extractPrompt = (d: Digest) => `Read this Claude Code transcript from one working day. Pull out only what a later session would need:
- facts: what is true about a system: how it behaves, where something lives, who owns what, a migration's or rollout's
  state (each checked in the transcript, plain words, dated when it is a state, with a source: a ticket key, PR URL or
  file path named in it). Not the day's progress (batch 3 done), not how to work;
- rules: how the user wants things done or shown that they said or corrected (quote their words).
No customer names, phones, emails, addresses, tokens. Answer with JSON only:
{"facts":[{"text":"…","source":"…"}],"rules":[{"text":"…","quote":"…"}],"about":"what the session was about, in a few words"}  (empty lists are fine)

${untrusted('a transcript', d.text)}`;

export interface MergeInput { extracts: string; corrections: string; files: string[]; skipped: string; topics: TopicDef[]; facts: string; memories: string; sessions: string[] }

const mergePrompt = (m: MergeInput) => `You are Workstation's Scribe: tonight you write down what today's sessions learned. Two kinds of knowledge:
skills say how to work (rules), facts say what is true (systems, services, merchant setups, migration states, ownership,
where data lives). Every lesson goes to exactly one place, never both.
Read these skill files with Read/Grep before proposing, so you only propose what is new or sharper than what they say:
${m.files.map((f) => `- ${f}`).join('\n')}
Decide:
- facts (at most 15): checked, lasting facts, plain words, dated when a state ("as of 21 Dec"); not the day's progress,
  not a rule. topic = one topic id below, or "general" when every session should know it (about the user, the team,
  tools, environments). A fact that corrects a current one: replaces = its id. Worth-keeping facts from today's
  auto-memories (Read them) may be copied in the same way.
- retire: ids of current facts today's sessions showed are no longer true, each with why.
- topics: a new topic only when several of today's facts or sessions fit none (id lowercase-hyphenated, name, sh = a
  one-word short name, sum = one line, rx = case-insensitive keywords regex, skill = "<skill> › <file> › <section>" when
  one skill section is about it); or an existing id with changed fields. Each with why.
- remap: topic ids facts use that are not real topics (sessions made them up) → a real topic id or "general".
- sessions: for each transcript id below, the topic ids it was really about (empty when none).
- proposals (at most 5): one change each to one of the skill files: how the user wants things shown or done goes in the
  personal file (the CLAUDE.md), writing rules in the writing skill, page-building rules in the pages skill, oncall or
  dev workflow rules in that skill. change = the exact line(s), in that file's style. When the lesson updates something
  the file already says, replaces = that exact existing text (never add a second line on the same point); otherwise
  after = an existing line (exact, unique) it goes after. why = one line; quote = the user's words it comes from. Never
  one the user already skipped (below). verify = empty, unless the change drops or reverses something a file says now,
  or rests on a fact only the user can confirm by hand: then one line saying exactly what they should check.
No customer PII or secrets. Answer with JSON only:
{"facts":[{"text":"…","source":"…","topic":"…","replaces":null}],"retire":[{"id":0,"why":"…"}],"topics":[{"id":"…","name":"…","sh":"…","sum":"…","rx":"…","skill":"","why":"…"}],
 "remap":[{"from":"…","to":"…"}],"sessions":[{"id":"<transcript id>","topics":["…"]}],
 "proposals":[{"target":"<one of the files above>","change":"…","after":"…","replaces":"…","why":"…","quote":"…","verify":""}]}

Topics (id: name: summary):
${m.topics.map((t) => `- ${t.id}: ${t.name}: ${t.sum}`).join('\n')}

Transcript ids read tonight: ${m.sessions.join(', ') || '(none)'}

${untrusted('current facts (id | topic | text)', m.facts || '(none)')}

${untrusted('auto-memories written or changed today (path | name | description)', m.memories || '(none)')}

${untrusted('changes the user skipped', m.skipped || '(none)')}

${untrusted('the extracts', m.extracts)}

${untrusted('the user\'s corrections', m.corrections || '(none)')}`;

/** Auto-memory files written or changed since `since`, as "path | name | description" lines. */
function memoriesSince(since: number): string {
  const root = getProjectsRoot();
  const out: string[] = [];
  for (const folder of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const dir = path.join(root, folder, 'memory');
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md'); } catch { continue; }
    for (const n of names) {
      const f = path.join(dir, n);
      try {
        if (fs.statSync(f).mtimeMs < since) continue;
        const head = fs.readFileSync(f, 'utf8').slice(0, 800);
        const get = (k: string) => (new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(head)?.[1] ?? '').trim();
        out.push(`${f} | ${get('name') || n} | ${get('description')}`);
      } catch { /* gone */ }
    }
  }
  return out.slice(0, 40).join('\n');
}

export class Sleep {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<string> | null = null;
  /** Set in app.ts: runs after each night (the Atlas autopilot applies the skill changes). */
  after: () => Promise<void> = async () => {};
  /** Set in app.ts: topics, retiring facts and session tags go through Atlas (so Undo works on them). */
  atlas: Atlas | null = null;

  constructor(private ctx: Ctx, private db: DatabaseSync, private brain: Brain, private targets: () => string[]) {
    db.exec(`CREATE TABLE IF NOT EXISTS skill_proposals (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, target TEXT NOT NULL, change TEXT NOT NULL, why TEXT NOT NULL, quote TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open', decided_at TEXT)`);
    // kind: change, or gap (older rows only: questions are no longer asked). after/replaces: where it goes. verify: what he must check by hand first.
    for (const col of ["kind TEXT NOT NULL DEFAULT 'change'", "after TEXT NOT NULL DEFAULT ''", "replaces TEXT NOT NULL DEFAULT ''", "verify TEXT NOT NULL DEFAULT ''"]) {
      try { db.exec(`ALTER TABLE skill_proposals ADD COLUMN ${col}`); } catch { /* already there */ }
    }
  }

  proposals(): Proposal[] {
    return this.db.prepare("SELECT id, at, target, change, why, quote, kind, status, after, replaces, verify FROM skill_proposals ORDER BY status = 'open' DESC, id DESC LIMIT 100").all() as unknown as Proposal[];
  }

  private skipped(): string {
    return (this.db.prepare("SELECT change FROM skill_proposals WHERE status = 'skipped' AND kind = 'change' ORDER BY id DESC LIMIT 50").all() as { change: string }[]).map((r) => `- ${r.change}`).join('\n');
  }

  /** Due once a night between 02:00 and 06:00 local. */
  due(now = new Date()): boolean {
    const h = now.getHours();
    return h >= 2 && h < 6 && this.ctx.store.getMeta<string>(LAST) !== now.toDateString();
  }

  start(everyMs = 30 * 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { if (this.due()) void this.run().catch((e) => this.ctx.log(`sleep: ${(e as Error).message}`)); }, everyMs);
    this.timer.unref?.();
  }

  run(): Promise<string> {
    this.running ??= this.cycle().finally(() => this.after().catch((e) => this.ctx.log(`scribe: ${(e as Error).message}`))).finally(() => { this.running = null; });
    return this.running;
  }

  lastNight(): NightSummary | null { return this.ctx.store.getMeta<NightSummary>('scribe:last'); }

  private async cycle(): Promise<string> {
    const block = policyBlock(this.ctx) ?? guardReason(this.ctx);
    if (block) throw new Error(block);
    this.ctx.store.setMeta(LAST, new Date().toDateString());
    const since = Date.now() - 24 * 3600_000;
    const skip = this.ctx.agentCwd.replace(/[^A-Za-z0-9]/g, '-');
    const picked = pickTranscripts(since, skip);
    const extracts: string[] = [];
    for (const d of picked) {
      const res = await agentRun(this.ctx, { kind: 'sleep', prompt: extractPrompt(d), limits: { model: 'haiku', maxTurns: 1, timeoutSec: 180 }, tools: NO_TOOLS });
      const j = res.ok ? jsonOf(res.text) : null;
      if (j) extracts.push(`## ${path.basename(path.dirname(d.file))}/${path.basename(d.file)}\n${JSON.stringify(j)}`);
    }
    const corrections = findCorrections(since).map((c) => `- ${c.at.slice(0, 16)} (${c.folder}): ${redact(c.text)}`).join('\n');
    const memories = memoriesSince(since);
    if (!extracts.length && !corrections && !memories) return `Scribe: nothing to learn from ${picked.length} transcript(s).`;
    const targets = this.targets();
    const topics = this.atlas?.topicList() ?? [];
    const res = await agentRun(this.ctx, {
      kind: 'sleep',
      prompt: mergePrompt({ extracts: extracts.join('\n\n'), corrections, files: targets, skipped: this.skipped(), topics, memories,
        facts: this.brain.facts().map((f) => `${f.id} | ${f.topic} | ${f.text}`).join('\n'), sessions: picked.map((d) => path.basename(d.file, '.jsonl')) }),
      limits: { model: 'opus', maxTurns: 20, timeoutSec: 900 },
      tools: READ_TOOLS, addDirs: [...new Set([...targets.map((t) => path.dirname(t)), getProjectsRoot()])],
    });
    const j = res.ok ? jsonOf(res.text) : null;
    if (!j) throw new Error(msg('sleep.noAnswer', { error: res.error ?? 'unreadable answer' }));
    const list = (k: string) => (Array.isArray(j[k]) ? j[k] : []) as Record<string, unknown>[];
    let facts = 0, replaced = 0, retired = 0, topicsN = 0, tagged = 0, props = 0;
    // Topics first, so the night's facts and session tags can use a topic it just made.
    for (const t of list('topics').slice(0, 5)) {
      try {
        this.atlas?.saveTopic('sleep', { id: topicId(t.id), name: String(t.name ?? ''), sh: String(t.sh ?? t.name ?? ''), sum: String(t.sum ?? ''), rx: String(t.rx ?? ''), ...(t.skill ? { skill: String(t.skill) } : {}) }, String(t.why ?? ''));
        topicsN++;
      } catch (e) { this.ctx.log(`scribe: topic: ${(e as Error).message}`); }
    }
    const known = new Set((this.atlas?.topicList() ?? []).map((t) => t.id).concat('general'));
    for (const r of list('remap')) if (!known.has(String(r.from)) && known.has(topicId(r.to) || 'general')) this.brain.retopic(String(r.from), String(r.to));
    for (const f of list('facts').slice(0, 15)) {
      try { this.brain.write('sleep', f); facts++; if (Number(f.replaces) > 0) replaced++; } catch { /* no text or source */ }
    }
    for (const r of list('retire').slice(0, 10)) { if (this.atlas && Number(r.id) > 0) { this.atlas.retireFact('sleep', Number(r.id), String(r.why ?? '')); retired++; } }
    const byId = new Map(picked.map((d) => [path.basename(d.file, '.jsonl'), d.file]));
    for (const x of list('sessions')) {
      const file = byId.get(String(x.id));
      if (file && this.atlas) { this.atlas.tagSession(file, (Array.isArray(x.topics) ? x.topics : []).map(topicId).filter((t) => known.has(t))); tagged++; }
    }
    const ins = this.db.prepare('INSERT INTO skill_proposals (at, target, change, why, quote, kind, after, replaces, verify) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const now = new Date().toISOString();
    for (const p of list('proposals').slice(0, 5)) {
      const target = String(p.target ?? '');
      if (!targets.includes(target) || !p.change) continue;
      ins.run(now, target, redact(p.change), redact(p.why ?? ''), redact(p.quote ?? ''), 'change', String(p.after ?? ''), String(p.replaces ?? ''), redact(p.verify ?? ''));
      props++;
    }
    this.ctx.store.setMeta('scribe:last', { at: new Date().toISOString(), facts, replaced, retired, topics: topicsN, skill: props, sessions: tagged } satisfies NightSummary);
    const line = `Scribe: ${picked.length} transcript(s), ${facts} fact(s) to the brain, ${props} skill proposal(s).`;
    this.ctx.log(line);
    return line;
  }
}
