// Atlas: one live map of what Workstation knows. Two kinds of knowledge (22 Dec): skills say how to work (Personal =
// ~/.claude/CLAUDE.md, his own skills, the team's, plugins'), facts say what is true (the brain, each fact with one topic
// or `general`). Topics (data/atlas-topics.json) tie facts and sessions about one thing together; a session's topics come
// from its name and typed messages, or from the nightly Scribe, which reads what it was really about. A new session gets
// the Briefer's briefing: every general fact, and each matching topic's facts, skill section and latest sessions.
// The index (in memory, rebuilt on change) also reads auto-memories, notes, data sources, MCP servers, workflows and
// Keychain entries (names only: a value is never read here) for atlas_find. Decisions are changes the crew or a session
// made: the autopilot applies them at once, except a session's change to a CLAUDE.md or skill and a night's change
// flagged with a check: those wait for him. Every applied decision keeps what it replaced, so Undo takes it back out.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Brain, LiveFact } from './brain.ts';
import { redact } from './feedback/redact.ts';
import { applyChange } from './knowledge.ts';
import { msg } from './messages.ts';

export type Area = 'work' | 'skills' | 'memory' | 'data' | 'tools' | 'keys';
export interface Item { id: string; area: Area; title: string; sum: string; ref: string; topic: string | null; at: string | null; fresh: boolean }
/** skill = the skill section that is about this topic, when one is (e.g. "checkout-dev › dev-env.md › Token migration"). */
export interface TopicDef { id: string; name: string; sh: string; sum: string; rx: string; skill?: string }
/** One Claude session (a transcript): terminal = its Workstation session, when it has one. */
/** sub = the ticket's summary for an issue's session, else the session's description; the folder when neither. */
export interface SessionRef { sid: string; file: string; started: string; title: string; sub: string | null; cwd: string | null; terminal: number | null }
export interface Topic { id: string; name: string; sh: string; sum: string; skill: string | null; facts: LiveFact[]; sessions: SessionRef[]; briefing: string }
export interface Skill { name: string; desc: string; path: string; files: { file: string; sections: string[] }[] }
export interface SkillGroup { id: 'always' | 'yours' | 'team' | 'plugin'; name: string; skills: Skill[] }
export type Status = 'open' | 'auto' | 'accepted' | 'skipped' | 'undone';
export interface Decision { id: string; title: string; why: string; conf: number | null; manual: boolean; status: Status; topic: string | null; by: string; at: string; kind: 'files' | 'proposal' | 'topic' | 'fact' }
export interface Crew { id: 'sleep' | 'briefer' | 'maintainer'; name: string; ini: string; line: string; running: boolean; last: string | null }

export class AtlasError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

export const DEFAULT_TOPICS: TopicDef[] = [
  { id: 'workstation', name: 'Workstation', sh: 'Workstation', sum: 'Workstation console, its crew and Atlas', rx: 'workstation|oncall.console' },
  { id: 'ellora', name: 'Ellora order service', sh: 'Ellora', sum: 'Ellora reads/writes rollout and parity', rx: 'ellora' },
  { id: 'discounts', name: 'Discounts and BXGY', sh: 'Discounts', sum: 'Discount codes, BXGY stacking, offers', rx: 'bxgy|buy x get y|discount' },
  { id: 'oncall', name: 'Oncall alerts', sh: 'Oncall', sum: 'Alert triage, SigNoz traces, closing tickets', rx: 'checkout-\\d{5}.*(alert|ticket)|new alert|one more alert' },
  { id: 'rewards', name: 'Rewards and loyalty', sh: 'Rewards', sum: 'Rewards, loyalty, wallets and ER redemption', rx: 'nector|easy ?rewardz|gyftr|loyalty|wallet' },
  { id: 'resolver', name: 'Platform Resolver', sh: 'Resolver', sum: 'Platform Resolver service and parity', rx: 'platform.?resolver' },
  { id: 'tokens', name: 'Shopify tokens', sh: 'Tokens', sum: 'Shopify expiring tokens, storefront access', rx: 'expiring token|offline token|access token|storefront' },
];

export interface KeySource { name: string; purpose: string; account: string }
export interface AtlasDeps {
  db: DatabaseSync;
  log: (s: string) => void;
  dataDir: string;
  /** ~/.claude */
  claudeDir: string;
  projectsRoot: () => string;
  /** Extra roots a decision may write in (team plugin, notes). */
  writeRoots: () => string[];
  notes: () => { name: string; title: string; updated_at: string }[];
  sources: () => { ref: string; name: string; type: string; env: string; has_secret: boolean }[];
  /** Keys a session can use with secret_run: data source passwords and keys saved on Atlas. */
  keySources: () => KeySource[];
  /** Keychain services listed by name only (gh, kwikscout…); true when an item exists. */
  keyServices: string[];
  keychainHas?: (service: string) => Promise<boolean>;
  workflowDirs: () => string[];
  crew: () => Crew[];
  brain: Brain;
  /** Workstation's sessions by Claude session id (a name and description name their topics). */
  sessionsById: () => Map<string, { id: number; name: string; note: string | null; sub: string | null }>;
}

const short = (s: string, m: number) => (s.length > m ? `${s.slice(0, m - 1).trimEnd()}…` : s);
const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const exists = (p: string) => { try { return fs.existsSync(p); } catch { return false; } };
const mtime = (p: string) => { try { return fs.statSync(p).mtime.toISOString(); } catch { return null; } };
const read = (p: string) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const dirs = (p: string) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => path.join(p, d.name)); } catch { return []; } };
const files = (p: string, ext: string) => { try { return fs.readdirSync(p).filter((f) => f.endsWith(ext)).map((f) => path.join(p, f)); } catch { return []; } };

/** The YAML-ish frontmatter of a markdown file: name and description (one line each). */
export function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const out: Record<string, string> = {};
  for (const l of (m?.[1] ?? '').split('\n')) { const k = /^(\w+):\s*(.*)$/.exec(l); if (k) out[k[1]] = k[2].replace(/^["']|["']$/g, '').trim(); }
  return out;
}

/** Top-level bullets of a CLAUDE.md: each is one rule (bold lead or first sentence as the title). */
export function rulesOf(text: string): { title: string; sum: string }[] {
  return text.split('\n').filter((l) => /^- \S/.test(l)).map((l) => {
    const t = l.slice(2).trim();
    const bold = /^\*\*(.+?)\*\*\s*(.*)$/.exec(t);
    const title = (bold ? bold[1] : t.split(/(?<=[.:;])\s|\s\(/)[0]).replace(/[.:;,]$/, '').slice(0, 90);
    return { title, sum: (bold ? bold[2] : t).slice(0, 220) };
  });
}

/** Messages he typed in a transcript (plain-text user turns, each cut to 300 chars, at most 60), its first timestamp and folder. */
export function transcriptHead(file: string): { started: string | null; text: string; cwd: string | null } {
  let started: string | null = null, cwd: string | null = null;
  const msgs: string[] = [];
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(8 << 20);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const raw of buf.subarray(0, n).toString('utf8').split('\n')) {
      if (!raw.includes('"type":"user"')) continue;
      let d: { type?: string; timestamp?: string; isMeta?: boolean; cwd?: string; message?: { content?: unknown } };
      try { d = JSON.parse(raw); } catch { continue; }
      cwd ??= typeof d.cwd === 'string' ? d.cwd : null;
      const c = d.message?.content;
      if (d.type !== 'user' || d.isMeta || typeof c !== 'string' || !c.trim() || c.startsWith('<')) continue; // typed text only
      started ??= d.timestamp ?? null;
      msgs.push(c.trim().replace(/\s+/g, ' ').slice(0, 300));
      if (msgs.length >= 60) break;
    }
  } finally { fs.closeSync(fd); }
  return { started, text: msgs.join('\n'), cwd };
}

/** The `## ` headings of a markdown file (its sections). */
export const sectionsOf = (text: string) => text.split('\n').filter((l) => /^## \S/.test(l)).map((l) => l.slice(3).replace(/\s*\{#[^}]*\}$/, '').trim()).slice(0, 40);

/** A night's change as one line: its file and the first line it adds. */
const changeTitle = (p: { target: string; change: string }) => `${path.basename(p.target)}: ${p.change.trim().replace(/^- /, '').split('\n')[0].slice(0, 150)}`;

const DAY = 24 * 3600_000;
const SCAN_DAYS = 30;
/** The crew's own proposer (the Scribe): its file changes apply at once (a session's change to the rules waits for him). */
const CREW = new Set(['sleep']);
const BRIEF_FACTS = 20;
const BRIEF_SESSIONS = 3;

export class Atlas {
  private items: Item[] = [];
  private indexedAt = '';
  private topicDefs: TopicDef[] = [];
  private watchers: fs.FSWatcher[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scanning: Promise<void> | null = null;
  onChange: () => void = () => {};
  /** Set in app.ts: the overnight proposals (the sleep cycle's), and how to accept / skip one that waits for him. */
  proposals: () => { id: number; at: string; target: string; change: string; why: string; kind: string; status: string; after: string; replaces: string; verify: string }[] = () => [];
  decideProposal: (id: number, accept: boolean) => Promise<void> = async () => {};

  constructor(private d: AtlasDeps) {
    // topics: set by the Scribe once it has read the session (it then wins over the name/keyword match); cwd: its folder.
    d.db.exec(`CREATE TABLE IF NOT EXISTS atlas_transcripts (file TEXT PRIMARY KEY, mtime REAL NOT NULL, started TEXT, head TEXT NOT NULL DEFAULT '');
      DROP TABLE IF EXISTS atlas_links; DROP TABLE IF EXISTS replays;
      CREATE TABLE IF NOT EXISTS atlas_keys (account TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, purpose TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS atlas_decisions (id INTEGER PRIMARY KEY, at TEXT NOT NULL, by TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        why TEXT NOT NULL DEFAULT '', conf INTEGER, manual INTEGER NOT NULL DEFAULT 0, topic TEXT, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        decided_at TEXT, undo TEXT)`);
    for (const col of ['topics TEXT', 'cwd TEXT']) { try { d.db.exec(`ALTER TABLE atlas_transcripts ADD COLUMN ${col}`); } catch { /* there */ } }
    this.topicDefs = this.loadTopics();
  }

  // ---------- topics ----------

  private get topicsFile() { return path.join(this.d.dataDir, 'atlas-topics.json'); }

  private loadTopics(): TopicDef[] {
    try { const t = JSON.parse(read(this.topicsFile)); if (Array.isArray(t) && t.length) return t; } catch { /* seed below */ }
    fs.mkdirSync(this.d.dataDir, { recursive: true });
    fs.writeFileSync(this.topicsFile, JSON.stringify(DEFAULT_TOPICS, null, 2));
    return DEFAULT_TOPICS;
  }

  private rx(t: TopicDef): RegExp | null { try { return new RegExp(t.rx, 'im'); } catch { return null; } }

  /** The first topic whose keywords appear in `text` (a fact or item with no topic of its own). */
  topicOf(text: string): string | null { return this.topicDefs.find((t) => this.rx(t)?.test(text))?.id ?? null; }

  /** Every topic `text` names. */
  topicsIn(text: string): string[] { return this.topicDefs.filter((t) => this.rx(t)?.test(text)).map((t) => t.id); }

  topicList(): TopicDef[] { return this.topicDefs; }

  /** The Scribe: a new topic (or a changed one, same id). Recorded as a decision, so Undo puts the list back. */
  saveTopic(by: string, def: TopicDef, why: string): void {
    const id = def.id;
    if (!id || !def.name || !def.rx || !this.rx(def)) throw new AtlasError(msg('atlas.badTopic', { id: id || '?' }));
    const before = this.topicDefs;
    const next = before.some((t) => t.id === id) ? before.map((t) => (t.id === id ? { ...t, ...def } : t)) : [...before, def];
    fs.writeFileSync(this.topicsFile, JSON.stringify(next, null, 2));
    this.topicDefs = next;
    this.record(by, 'topic', `${before.some((t) => t.id === id) ? 'Topic changed' : 'New topic'}: ${def.name}`, why, id, { before });
  }

  /** The Scribe: a fact that stopped being true leaves briefings and search; Undo brings it back. */
  retireFact(by: string, fact: number, why: string): void {
    const f = this.d.brain.facts().find((x) => x.id === fact);
    if (!f || !this.d.brain.retire(fact)) return;
    this.record(by, 'fact', `Retired fact: ${f.text.slice(0, 120)}`, why, f.topic, { fact });
  }

  /** The Scribe: what a session was about, once it has read it. */
  tagSession(file: string, topics: string[]): void {
    this.d.db.prepare('UPDATE atlas_transcripts SET topics = ? WHERE file = ?').run(topics.join(','), file);
  }

  private record(by: string, kind: 'topic' | 'fact', title: string, why: string, topic: string | null, undo: unknown): void {
    const t = new Date().toISOString();
    this.d.db.prepare("INSERT INTO atlas_decisions (at, by, kind, title, why, manual, topic, payload, status, decided_at, undo) VALUES (?, ?, ?, ?, ?, 0, ?, '{}', 'auto', ?, ?)")
      .run(t, by, kind, redact(title).slice(0, 160), redact(why).slice(0, 400), topic, t, JSON.stringify(undo));
    this.onChange();
  }

  /** Every transcript started in the last SCAN_DAYS, cached by mtime: only new or grown ones are read again. Yields between files. */
  private async scanTranscripts(): Promise<boolean> {
    let changed = false;
    const root = this.d.projectsRoot();
    const since = Date.now() - SCAN_DAYS * DAY;
    const get = this.d.db.prepare('SELECT mtime, cwd FROM atlas_transcripts WHERE file = ?');
    const put = this.d.db.prepare(`INSERT INTO atlas_transcripts (file, mtime, started, head, cwd) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file) DO UPDATE SET mtime = excluded.mtime, started = excluded.started, head = excluded.head, cwd = excluded.cwd`);
    for (const dir of dirs(root).filter((d) => !path.basename(d).startsWith('-private'))) { // headless runs' folders
      for (const f of files(dir, '.jsonl')) {
        let m: number;
        try { m = fs.statSync(f).mtimeMs; } catch { continue; }
        if (m < since) continue;
        const had = get.get(f) as { mtime: number; cwd: string | null } | undefined;
        if (had && had.mtime >= m && had.cwd) continue;
        try { const h = transcriptHead(f); put.run(f, m, h.started, redact(h.text), h.cwd); changed = true; } catch { /* unreadable: skip */ }
        await new Promise((r) => setImmediate(r));
      }
    }
    return changed;
  }

  private transcriptScan: Promise<void> | null = null;
  /** The transcript scan runs beside the index (the first one reads a month of transcripts); topics update when it ends. */
  private scanInBackground(): void {
    this.transcriptScan ??= this.scanTranscripts().then((changed) => { if (changed) this.onChange(); }, (e) => this.d.log(`atlas: transcripts: ${(e as Error).message}`)).finally(() => { this.transcriptScan = null; });
  }

  /** Tests and the nightly Scribe: wait for the transcripts too. */
  async settle(): Promise<void> { this.scanInBackground(); await this.transcriptScan; }

  /** Every session of the last month with its topics: the Scribe's when it has read it, otherwise the ones its
   *  Workstation name/description names or at least two of his typed messages name. Newest first. */
  private sessions(): (SessionRef & { topics: string[] })[] {
    const rows = this.d.db.prepare("SELECT file, started, head, topics, cwd FROM atlas_transcripts WHERE started IS NOT NULL AND head != '' ORDER BY started DESC").all() as { file: string; started: string; head: string; topics: string | null; cwd: string | null }[];
    const byId = this.d.sessionsById();
    return rows.map((r) => {
      const sid = path.basename(r.file, '.jsonl'), ws = byId.get(sid);
      const msgs = r.head.split('\n');
      const topics = r.topics != null ? r.topics.split(',').filter(Boolean)
        : this.topicDefs.filter((t) => { const rx = this.rx(t); return !!rx && (msgs.filter((m) => rx.test(m)).length >= 2 || (!!ws && rx.test(`${ws.name} ${ws.note ?? ''} ${ws.sub ?? ''}`))); }).map((t) => t.id);
      return { sid, file: r.file, started: r.started, title: ws?.name ?? short(msgs[0] ?? sid, 90), sub: ws?.sub ? short(ws.sub, 120) : null, cwd: r.cwd, terminal: ws?.id ?? null, topics };
    });
  }

  topics(): Topic[] {
    const facts = this.d.brain.facts(), sessions = this.sessions();
    return this.topicDefs.map((t) => {
      const mine = sessions.filter((x) => x.topics.includes(t.id)).map(({ topics: _t, ...x }) => x);
      const tf = facts.filter((f) => f.topic === t.id);
      return { id: t.id, name: t.name, sh: t.sh, sum: t.sum, skill: t.skill ?? null, facts: tf, sessions: mine, briefing: this.topicBrief(t, tf, mine) };
    });
  }

  /** General facts: every new session gets them. */
  general(): LiveFact[] { return this.d.brain.facts().filter((f) => f.topic === 'general' || !this.topicDefs.some((t) => t.id === f.topic)); }

  private topicBrief(t: TopicDef, facts: LiveFact[], sessions: SessionRef[]): string {
    const lines = [`${t.name}:`, ...facts.slice(0, BRIEF_FACTS).map((f) => `- ${f.text} (${f.source})`)];
    if (t.skill) lines.push(`Rules for it: ${t.skill}`);
    const recent = sessions.slice(0, BRIEF_SESSIONS);
    if (recent.length) lines.push('Earlier sessions on it (grep the transcript if you need one; their files are in the folder):', ...recent.map((x) => `- ${x.started.slice(0, 10)} "${x.title}${x.sub ? ` · ${x.sub}` : ''}": ${x.file}${x.cwd ? ` · folder ${x.cwd}` : ''}`));
    return lines.join('\n');
  }

  /** The Briefer: what a new session whose name/description/ticket is `text` starts with: every general fact, then each
   *  topic the text names (its facts, skill section and latest sessions). Null when there is nothing to say. */
  briefingFor(text: string): string | null {
    const ids = this.topicsIn(text);
    const general = this.general().slice(0, BRIEF_FACTS);
    const topics = this.topics().filter((t) => ids.includes(t.id) && (t.facts.length || t.sessions.length || t.skill));
    if (!general.length && !topics.length) return null;
    this.d.db.prepare("INSERT INTO meta (k, v) VALUES ('atlas:briefed', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1").run();
    return ['Atlas briefing (checked facts from earlier sessions; facts with a date are that day\'s state):',
      ...(general.length ? ['General:', ...general.map((f) => `- ${f.text} (${f.source})`)] : []),
      ...topics.map((t) => t.briefing)].join('\n');
  }

  /** Skills by who owns them: Personal (always on), his own, the team's, plugins'. Each with its files' sections. */
  skills(): SkillGroup[] {
    const real = (q: string) => { try { return fs.realpathSync(q); } catch { return q; } };
    const team = this.d.writeRoots()[0] ? real(this.d.writeRoots()[0]) : null;
    const filesOf = (dir: string) => files(dir, '.md').sort((a, b) => Number(path.basename(b) === 'SKILL.md') - Number(path.basename(a) === 'SKILL.md') || a.localeCompare(b))
      .map((f) => ({ file: path.basename(f), sections: sectionsOf(read(f)) }));
    const skill = (dir: string): Skill | null => {
      const f = path.join(dir, 'SKILL.md');
      if (!exists(f)) return null;
      const fm = frontmatter(read(f));
      return { name: fm.name || path.basename(dir), desc: fm.description ?? '', path: real(dir), files: filesOf(dir) };
    };
    const personal = path.join(this.d.claudeDir, 'CLAUDE.md');
    const groups: SkillGroup[] = [
      { id: 'always', name: 'Always on', skills: [{ name: 'Personal', desc: 'How you want things shown and done (~/.claude/CLAUDE.md): every session reads it', path: personal, files: [{ file: 'CLAUDE.md', sections: sectionsOf(read(personal)) }] }] },
      { id: 'yours', name: 'Yours', skills: [] }, { id: 'team', name: 'Team', skills: [] },
    ];
    const seen = new Set<string>();
    for (const dir of dirs(path.join(this.d.claudeDir, 'skills'))) {
      const s = skill(dir);
      if (!s || seen.has(s.path)) continue; // an alias link (review-page → pages) lists once
      seen.add(s.path);
      groups[team && s.path.startsWith(`${team}/`) ? 2 : 1].skills.push(s);
    }
    const byPlugin = new Map<string, Skill[]>();
    for (const dir of this.pluginSkillDirs()) {
      const s = skill(dir);
      const plugin = path.basename(path.dirname(path.dirname(path.dirname(dir))));
      if (s) byPlugin.set(plugin, [...(byPlugin.get(plugin) ?? []), s]);
    }
    for (const [plugin, skills] of byPlugin) groups.push({ id: 'plugin', name: plugin.charAt(0).toUpperCase() + plugin.slice(1), skills });
    return groups.filter((g) => g.skills.length);
  }

  // ---------- index ----------

  private async keyItems(): Promise<Item[]> {
    const out: Item[] = this.d.keySources().map((k) => ({ id: `key:${k.account}`, area: 'keys' as Area, title: k.name, sum: `oncall-console · ${k.purpose}`, ref: 'Keychain › oncall-console', topic: null, at: null, fresh: false }));
    for (const s of this.d.keyServices) {
      if (this.d.keychainHas && await this.d.keychainHas(s).catch(() => false)) out.push({ id: `key:${s}`, area: 'keys', title: s, sum: `Keychain › ${s} (used by its own tool)`, ref: `Keychain › ${s}`, topic: null, at: null, fresh: false });
    }
    return out;
  }

  /** Rebuilds the index from every source. Cheap except the first transcript scan. */
  async index(): Promise<void> {
    if (this.scanning) return this.scanning;
    this.scanning = (async () => {
      this.topicDefs = this.loadTopics();
      this.scanInBackground();
      const items: Omit<Item, 'topic' | 'fresh'>[] = [];
      const add = (area: Area, id: string, title: string, sum: string, ref: string, at: string | null) => items.push({ id, area, title, sum: redact(sum), ref, at });
      const personal = path.join(this.d.claudeDir, 'CLAUDE.md');
      for (const r of rulesOf(read(personal))) add('work', `rule:${sha(r.title)}`, r.title, r.sum, personal, mtime(personal));
      const seen = new Set<string>();
      const skillDirs = [...dirs(path.join(this.d.claudeDir, 'skills')), ...this.pluginSkillDirs()];
      for (const s of skillDirs) {
        const f = path.join(s, 'SKILL.md');
        if (!exists(f)) continue;
        const fm = frontmatter(read(f));
        const name = fm.name || path.basename(s);
        if (seen.has(name)) continue;
        seen.add(name);
        add('skills', `skill:${name}`, name, fm.description ?? '', f, mtime(f));
      }
      for (const dir of dirs(this.d.projectsRoot())) {
        for (const f of files(path.join(dir, 'memory'), '.md')) {
          if (path.basename(f) === 'MEMORY.md') continue;
          const fm = frontmatter(read(f));
          const feedback = /feedback/.test(fm.type ?? '') || path.basename(f).startsWith('feedback_');
          add(feedback ? 'work' : 'memory', `mem:${f}`, fm.name || path.basename(f, '.md'), fm.description ?? '', f, mtime(f));
        }
      }
      for (const b of this.d.brain.facts()) {
        const first = (b.text.split(/(?<=\.)\s/)[0] ?? b.text).replace(/\.$/, '');
        const title = first.length <= 90 ? first : `${first.slice(0, 88).replace(/\s+\S*$/, '')}…`; // first sentence, whole words
        add('memory', `fact:${b.id}`, title, `${b.text} · ${b.source}`, `brain fact #${b.id}`, b.at);
      }
      for (const n of this.d.notes()) add('memory', `note:${n.name}`, n.title || n.name, 'Note', `note ${n.name}`, n.updated_at);
      for (const s of this.d.sources()) add('data', `src:${s.ref}`, s.name, `${s.type} · ${s.env}`, `Data › ${s.name}`, null);
      for (const t of this.mcpServers()) add('tools', `tool:${t.name}`, t.name, t.sum, t.ref, null);
      for (const w of this.d.workflowDirs().flatMap((d) => files(d, '.js').concat(files(d, '.md')))) add('tools', `wf:${w}`, path.basename(w).replace(/\.(js|md)$/, ''), 'Workflow', w, mtime(w));
      const keys = await this.keyItems();
      const now = Date.now();
      const factTopic = new Map(this.d.brain.facts().map((f) => [`fact:${f.id}`, f.topic]));
      this.items = [...items, ...keys].map((i) => ({
        ...i,
        // a skill's description names many things it is not about; keys belong to no topic
        topic: factTopic.get(i.id) ?? (i.area === 'keys' || i.area === 'skills' ? null : this.topicOf(`${i.title} ${i.sum}`)),
        fresh: !!i.at && now - Date.parse(i.at) < DAY,
      }));
      this.indexedAt = new Date().toISOString();
    })().finally(() => { this.scanning = null; });
    await this.scanning;
    this.onChange();
  }

  private pluginSkillDirs(): string[] {
    const cache = path.join(this.d.claudeDir, 'plugins', 'cache');
    // cache/<marketplace>/<plugin>/<version>/skills/<skill>
    return dirs(cache).flatMap(dirs).flatMap((p) => dirs(p).slice(-1)).flatMap((v) => dirs(path.join(v, 'skills')));
  }

  /** MCP servers: the user's ~/.claude.json, enabled plugins' .mcp.json and Workstation's own. */
  private mcpServers(): { name: string; sum: string; ref: string }[] {
    const out: { name: string; sum: string; ref: string }[] = [{ name: 'workstation', sum: 'Workstation tools: data, notes, brain, Atlas, replies, PRs', ref: 'server/sessions/mcp.ts' }];
    const user = path.join(path.dirname(this.d.claudeDir), '.claude.json');
    try { for (const n of Object.keys(JSON.parse(read(user)).mcpServers ?? {})) out.push({ name: n, sum: 'MCP server (user config)', ref: user }); } catch { /* none */ }
    const cache = path.join(this.d.claudeDir, 'plugins', 'cache');
    for (const v of dirs(cache).flatMap(dirs).flatMap((p) => dirs(p).slice(-1))) {
      const f = path.join(v, '.mcp.json');
      try { for (const n of Object.keys(JSON.parse(read(f)).mcpServers ?? JSON.parse(read(f)))) out.push({ name: n, sum: `MCP server (plugin ${path.basename(path.dirname(v))})`, ref: f }); } catch { /* none */ }
    }
    return out.filter((t, i, a) => a.findIndex((x) => x.name === t.name) === i);
  }

  /** Re-index on change: skill, memory and CLAUDE.md folders are watched; other sources call `touch`. */
  watch(): void {
    const roots = [this.d.claudeDir, path.join(this.d.claudeDir, 'skills'), ...dirs(this.d.projectsRoot()).map((p) => path.join(p, 'memory')).filter(exists), ...this.d.workflowDirs().filter(exists)];
    for (const r of roots) {
      try { this.watchers.push(fs.watch(r, { persistent: false }, (_e, f) => { if (!f || /\.(md|json|js)$/.test(String(f))) this.touch(); })); } catch { /* gone */ }
    }
  }

  stop(): void { for (const w of this.watchers) w.close(); this.watchers = []; if (this.timer) clearTimeout(this.timer); }

  /** Something changed: re-index within 2 s (debounced). */
  touch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.index().catch((e) => this.d.log(`atlas: ${(e as Error).message}`)); }, 2000);
    this.timer.unref?.();
  }

  // ---------- read ----------

  decisions(): Decision[] {
    // Link rows are the retired Librarian's (its table is gone): not shown, and no longer undoable.
    const own = (this.d.db.prepare("SELECT * FROM atlas_decisions WHERE kind != 'link' ORDER BY id DESC LIMIT 200").all() as unknown as Row[]).map((r) => ({
      id: String(r.id), title: r.title, why: r.why, conf: r.conf, manual: !!r.manual, status: r.status as Status, topic: r.topic, by: r.by, at: r.at, kind: r.kind as Decision['kind'],
    }));
    // Only a night's change flagged with a check stays open (the autopilot applies the rest); gaps are no longer shown.
    const props = this.proposals().filter((p) => p.status === 'open' && p.kind === 'change').map((p) => ({
      id: `p${p.id}`, title: changeTitle(p), why: p.verify || p.why,
      conf: null, manual: true, status: 'open' as Status, topic: null, by: 'sleep', at: p.at, kind: 'proposal' as const,
    }));
    return [...props, ...own];
  }

  /** The page: topics, general facts, skills, the data/tools/keys reference, decisions and crew. */
  data() {
    return {
      topics: this.topics(), general: this.general(), skills: this.skills(),
      ref: this.items.filter((i) => i.area === 'data' || i.area === 'tools' || i.area === 'keys'),
      decisions: this.decisions(), crew: this.d.crew(), indexedAt: this.indexedAt,
    };
  }

  /** atlas_find: items whose title/summary/ref match the most words (all areas; keys by name only). */
  find(query: string): Pick<Item, 'id' | 'area' | 'title' | 'sum' | 'ref' | 'topic'>[] {
    const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((w) => w.length >= 2))].slice(0, 8);
    const topic = this.topicDefs.find((t) => words.includes(t.id));
    return this.items
      .map((i) => { const hay = `${i.title} ${i.sum} ${i.ref}`.toLowerCase(); return { i, n: words.filter((w) => hay.includes(w)).length + (topic && i.topic === topic.id ? 1 : 0) }; })
      .filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 25)
      .map(({ i }) => ({ id: i.id, area: i.area, title: i.title, sum: i.sum, ref: i.ref, topic: i.topic }));
  }

  /** atlas_item: one item, with its file's text when it is a markdown file (never a key's value). */
  item(id: string): Item & { text?: string } {
    const i = this.items.find((x) => x.id === id);
    if (!i) throw new AtlasError(msg('atlas.noItem'), 404);
    return i.ref.startsWith('/') && i.ref.endsWith('.md') && i.area !== 'keys' ? { ...i, text: read(i.ref).slice(0, 20_000) } : i;
  }

  // ---------- decisions ----------

  private allowed(p: string): string {
    const abs = path.resolve(p.replace(/^~(?=\/|$)/, path.dirname(this.d.claudeDir)));
    const real = (q: string) => { try { return fs.realpathSync(q); } catch { return path.resolve(q); } };
    let base = abs, rest = '';
    while (!exists(base) && path.dirname(base) !== base) { rest = path.join(path.basename(base), rest); base = path.dirname(base); }
    const target = path.join(real(base), rest); // a new file may sit in a new folder
    const roots = [this.d.claudeDir, ...this.d.writeRoots()].map(real);
    if (!target.endsWith('.md') || !roots.some((r) => target === r || target.startsWith(`${r}/`))) throw new AtlasError(msg('atlas.badPath', { path: p }));
    return target;
  }

  /** A change to what every session loads (a CLAUDE.md or a skill) always asks. */
  private loadsEverywhere(p: string): boolean { return /CLAUDE\.md$|\/SKILL\.md$|\/skills\//.test(p) || this.d.writeRoots().slice(0, 1).some((r) => r && p.startsWith(r)); }

  /** atlas_propose / the crew: one decision, applied at once unless it must wait for him (manual). */
  async propose(by: string, args: Record<string, unknown>): Promise<{ id: number; status: Status }> {
    const title = redact(String(args.title ?? '').trim()).slice(0, 160);
    if (!title) throw new AtlasError(msg('atlas.needsTitle'));
    const conf = args.conf == null ? null : Math.max(0, Math.min(100, Math.round(Number(args.conf))));
    const topic = typeof args.topic === 'string' && this.topicDefs.some((t) => t.id === args.topic) ? args.topic : null;
    let manual = args.manual === true;
    {
      const writes = (Array.isArray(args.writes) ? args.writes : []).map((w: { path?: unknown; text?: unknown }) => ({ path: this.allowed(String(w.path ?? '')), text: String(w.text ?? '') }));
      const removes = (Array.isArray(args.removes) ? args.removes : []).map((p: unknown) => this.allowed(String(p)));
      if (!writes.length && !removes.length) throw new AtlasError(msg('atlas.nothingToDo'));
      var payload: unknown = { writes, removes };
      if (!CREW.has(by) && [...writes.map((w) => w.path), ...removes].some((p) => this.loadsEverywhere(p))) manual = true;
    }
    const id = Number(this.d.db.prepare('INSERT INTO atlas_decisions (at, by, kind, title, why, conf, manual, topic, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), by, 'files', title, redact(String(args.why ?? '')).slice(0, 400), conf, manual ? 1 : 0, topic, JSON.stringify(payload)).lastInsertRowid);
    const status: Status = manual ? 'open' : await this.apply(id, 'auto');
    this.onChange();
    return { id, status };
  }

  private row(id: number): Row {
    const r = this.d.db.prepare('SELECT * FROM atlas_decisions WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new AtlasError(msg('atlas.noDecision'), 404);
    return r;
  }

  /** Applies an open decision (a file change). */
  private async apply(id: number, how: 'auto' | 'accepted'): Promise<Status> {
    const r = this.row(id);
    if (r.status !== 'open') throw new AtlasError(msg('atlas.decided'), 409);
    const p = JSON.parse(r.payload);
    let undo: unknown;
    const status: Status = how;
    {
      const text = (w: { text: string }) => (w.text.endsWith('\n') ? w.text : `${w.text}\n`);
      const before = [...p.writes.map((w: { path: string; text: string }) => ({ f: w.path, wrote: text(w) })), ...p.removes.map((f: string) => ({ f, wrote: null }))]
        .map(({ f, wrote }) => ({ path: f, text: exists(f) ? read(f) : null, wrote }));
      for (const w of p.writes as { path: string; text: string }[]) { fs.mkdirSync(path.dirname(w.path), { recursive: true }); fs.writeFileSync(w.path, text(w)); }
      for (const f of p.removes as string[]) if (exists(f)) fs.unlinkSync(f);
      await commit(before.map((b) => b.path), `atlas: ${r.title}`);
      undo = before;
    }
    this.d.db.prepare('UPDATE atlas_decisions SET status = ?, decided_at = ?, undo = ? WHERE id = ?').run(status, new Date().toISOString(), JSON.stringify(undo ?? null), id);
    this.touch();
    return status;
  }

  /** The autopilot, at start and after each night: applies every open decision that needn't wait, and the night's file
   *  changes that carry no check (each becomes a decision of its own, so Undo works on it). */
  async autopilot(): Promise<number> {
    let n = 0;
    for (const { id } of this.d.db.prepare("SELECT id FROM atlas_decisions WHERE status = 'open' AND manual = 0 ORDER BY id").all() as { id: number }[]) {
      try { if (await this.apply(id, 'auto') === 'auto') n++; } catch (e) { this.d.log(`atlas autopilot #${id}: ${(e as Error).message}`); }
    }
    for (const p of this.proposals().filter((x) => x.status === 'open' && x.kind === 'change' && !x.verify)) {
      try {
        if (!exists(p.target)) continue;
        await this.propose('sleep', { title: changeTitle(p), why: p.why, writes: [{ path: p.target, text: applyChange(read(p.target), p.change.trim(), p.after, p.replaces) }] });
        this.d.db.prepare("UPDATE skill_proposals SET status = 'accepted', decided_at = ? WHERE id = ?").run(new Date().toISOString(), p.id);
        n++;
      } catch (e) { this.d.log(`atlas autopilot p${p.id}: ${(e as Error).message}`); }
    }
    if (n) this.onChange();
    return n;
  }

  async accept(id: string): Promise<void> {
    if (id.startsWith('p')) { await this.decideProposal(Number(id.slice(1)), true); this.onChange(); return; }
    await this.apply(Number(id), 'accepted');
    this.onChange();
  }

  async skip(id: string): Promise<void> {
    if (id.startsWith('p')) { await this.decideProposal(Number(id.slice(1)), false); this.onChange(); return; }
    const r = this.row(Number(id));
    if (r.status !== 'open') throw new AtlasError(msg('atlas.decided'), 409);
    this.d.db.prepare("UPDATE atlas_decisions SET status = 'skipped', decided_at = ? WHERE id = ?").run(new Date().toISOString(), r.id);
    this.onChange();
  }

  /** Takes an applied decision back out. A file edited since keeps those edits: only the decision's own change is swapped back. */
  async undo(id: string): Promise<void> {
    const r = this.row(Number(id));
    if (r.status !== 'auto' && r.status !== 'accepted') throw new AtlasError(msg('atlas.notApplied'), 409);
    const u = JSON.parse(r.undo ?? 'null');
    if (r.kind === 'topic') {
      fs.writeFileSync(this.topicsFile, JSON.stringify(u.before, null, 2));
      this.topicDefs = u.before;
    } else if (r.kind === 'fact') {
      this.d.brain.restore(u.fact);
    } else {
      const back = (u as { path: string; text: string | null; wrote?: string | null }[]).map((b) => {
        const cur = exists(b.path) ? read(b.path) : null;
        if (b.wrote === undefined || cur === b.wrote) return { path: b.path, text: b.text }; // older decisions kept no `wrote`
        const text = cur != null && b.text != null && b.wrote != null ? unapply(cur, b.text, b.wrote) : null;
        if (text == null) throw new AtlasError(msg('atlas.undoStale', { file: path.basename(b.path) }), 409);
        return { path: b.path, text };
      });
      for (const b of back) {
        if (b.text == null) { if (exists(b.path)) fs.unlinkSync(b.path); } else { fs.mkdirSync(path.dirname(b.path), { recursive: true }); fs.writeFileSync(b.path, b.text); }
      }
      await commit((u as { path: string }[]).map((b) => b.path), `atlas: undo ${r.title}`);
    }
    this.d.db.prepare("UPDATE atlas_decisions SET status = 'undone', decided_at = ? WHERE id = ?").run(new Date().toISOString(), r.id);
    this.touch();
    this.onChange();
  }

  // ---------- keys ----------

  /** A key saved on Atlas: its name and purpose here, the value only in the Keychain (`save` does that). */
  async saveKey(o: { name?: unknown; purpose?: unknown; value?: unknown }, save: (account: string, value: string) => Promise<void>): Promise<void> {
    const name = String(o.name ?? '').trim().slice(0, 60), purpose = String(o.purpose ?? '').trim().slice(0, 160), value = String(o.value ?? '');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    if (!slug || !purpose) throw new AtlasError(msg('atlas.keyFields'));
    const account = `key:${slug}`;
    await save(account, value);
    this.d.db.prepare('INSERT OR REPLACE INTO atlas_keys (account, name, purpose, at) VALUES (?, ?, ?, ?)').run(account, name, purpose, new Date().toISOString());
    this.touch();
  }

  savedKeys(): KeySource[] {
    return this.d.db.prepare('SELECT account, name, purpose FROM atlas_keys ORDER BY name').all() as unknown as KeySource[];
  }
}

/** `cur` without the change that turned `before` into `wrote`: the changed middle is swapped back when `cur` holds it once; null when it can't be found. */
export function unapply(cur: string, before: string, wrote: string): string | null {
  let a = 0;
  while (a < before.length && a < wrote.length && before[a] === wrote[a]) a++;
  let b = 0;
  while (b < before.length - a && b < wrote.length - a && before[before.length - 1 - b] === wrote[wrote.length - 1 - b]) b++;
  const x = before.slice(a, before.length - b), y = wrote.slice(a, wrote.length - b);
  return y && cur.indexOf(y) >= 0 && cur.indexOf(y) === cur.lastIndexOf(y) ? cur.replace(y, () => x) : null;
}

interface Row { id: number; at: string; by: string; kind: string; title: string; why: string; conf: number | null; manual: number; topic: string | null; payload: string; status: string; decided_at: string | null; undo: string | null }

type Git = (cwd: string, args: string[]) => Promise<void>;
let git: Git = (cwd, args) => new Promise((ok, fail) => execFile('git', ['-C', cwd, ...args], { timeout: 30_000 }, (e) => (e ? fail(e) : ok())));
/** Tests replace git. */
export function setAtlasGit(g: Git): void { git = g; }

/** Commits the changed files in each git repo they sit in; files outside a repo (~/.claude) are left as written. */
async function commit(paths: string[], message: string): Promise<void> {
  const byDir = new Map<string, string[]>();
  for (const p of paths) { const d = path.dirname(p); byDir.set(d, [...(byDir.get(d) ?? []), path.basename(p)]); }
  for (const [dir, names] of byDir) {
    if (!exists(dir)) continue;
    try { await git(dir, ['rev-parse', '--git-dir']); } catch { continue; }
    try { await git(dir, ['add', '-A', '--', ...names]); await git(dir, ['commit', '-m', message.slice(0, 100), '--', ...names]); } catch { /* nothing to commit */ }
  }
}
