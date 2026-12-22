// PM agent (M2): after a milestone ships, and with the Maintainer's two-weekly pass, one Claude session walks every
// flow of the running console in Chrome (test data only), reads the signals (feedback queue, which pages get used,
// sessions) and files ranked proposals into the Maintainer's queue. Rajath accepts one (it is typed into the
// Maintainer as work) or rejects it. The session never acts in his name: its hook turns every "ask" into a deny
// (marker file data/sessions/pm/<terminal>, read by scripts/session-hook.mjs), and its prompt rules out gates,
// approvals, posts and starting sessions.
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { msg } from './messages.ts';

export interface Proposal { id: number; created_at: string; title: string; detail: string; evidence: string; impact: number; status: 'open' | 'accepted' | 'rejected'; decided_at: string | null; terminal: number | null }
export class PmError extends Error { constructor(message: string, readonly status = 400) { super(message); } }

const VIEWS = new Set(['home', 'list', 'issue', 'session', 'reviews', 'dev', 'prs', 'data', 'guide', 'notes', 'machine']);

/** Proposals one pass may file (it filed 14 twice on 10 Dec with "at most 8" only in the prompt). */
const MAX_PROPOSALS = 8;

export const pmPrompt = (port: number, repo: string) => [
  'You are the PM agent for this console (Workstation): one pass over the running app to find what would make it better for the user. ',
  `The app runs at http://127.0.0.1:${port}/ — open it with Claude in Chrome in a new tab. The design it is built from is ${repo}/design/workstation/index.html (App map, Flows), and the Guide (#/guide) shows the flows as built.`,
  '\n\n1. Walk every page and every flow in the app map: what it shows, empty states, what a click does, what is slow, confusing or missing against the design.',
  ' On every page click "Explain this page": the Guide section it opens must say in a line what each button on that page does, and match what the button really does; a missing or wrong one is a finding.',
  ' Then read that section as a newcomer who has never seen the page: does it say what the page\'s things are (on Atlas: a fact, a topic, a skill, the crew), not just its buttons? A page whose ideas are never explained is a finding (22 Dec: Atlas listed only buttons through two passes).',
  '\n2. pm_signals (your only data source: never read the database or data files with the shell): the feedback queue, which pages the user opens, sessions by kind, and what they did with earlier proposals (don\'t repeat a rejected one).',
  '\n3. propose_improvement for each finding worth doing (at most 8, highest impact first), with the evidence you saw. Decide what you can: a bug, a mismatch between pages or with the design/Guide, or anything a rule in CLAUDE.md already settles gets needs_decision false and goes straight to the Maintainer to build. needs_decision true only for a real judgement call (new behaviour he would notice, a trade-off no rule covers), with the question in detail.',
  '\n4. mark_done with one line.',
  '\n\nTest data only. NEVER: answer a gate (Allow/Deny), approve or post anything, click Approve, Post review, Test, Attach to ticket, Send to session, Fix, Accept or Reject, start, stop or fresh-start a session, turn the watcher on, Refresh sources, or write a note. ',
  'Look, read and hover; that is all. Nothing you do may reach Jira, Slack, GitHub or a real issue.',
].join('');

/** A pass still counts as running while its session runs and isn't done: a stopped, unfinished one blocked every later pass (204, 10–18 Dec). */
export const passAlive = (r: { done: number; want_running: number } | null | undefined) => !!r && !r.done && !!r.want_running;

export class Pm {
  /** Set in app.ts: starts the pass's session in the console repo; returns its terminal id. */
  startSession: ((prompt: string) => Promise<number>) | null = null;
  /** Set in app.ts: types a line into the Maintainer. */
  sendToMaintainer: ((line: string) => Promise<void>) | null = null;
  /** Set in app.ts: open feedback, for the signals. */
  feedback: () => { id: number; note: string; status: string; kind: string; occurrences: number }[] = () => [];
  /** Set in app.ts: sessions by kind (tasks, reviews, issues) and whether they're done. */
  sessions: () => Record<string, number> = () => ({});

  constructor(private db: DatabaseSync, private dataDir: string, private port: number, private repo: string) {
    db.exec(`CREATE TABLE IF NOT EXISTS pm_proposals (
      id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, evidence TEXT NOT NULL,
      impact INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', decided_at TEXT, terminal INTEGER);
    CREATE TABLE IF NOT EXISTS page_views (day TEXT NOT NULL, view TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, view));`);
  }

  private markerDir(): string { return path.join(this.dataDir, 'sessions', 'pm'); }
  isPm(terminal: number): boolean { return fs.existsSync(path.join(this.markerDir(), String(terminal))); }

  /** Which page Rajath opened (the UI reports each route change). */
  recordView(view: unknown): void {
    if (typeof view !== 'string' || !VIEWS.has(view)) return;
    this.db.prepare('INSERT INTO page_views (day, view, n) VALUES (?, ?, 1) ON CONFLICT(day, view) DO UPDATE SET n = n + 1').run(new Date().toISOString().slice(0, 10), view);
  }

  /** Set in app.ts (`passAlive` on the terminal's row). */
  alive: (terminal: number) => boolean = () => false;

  /** The PM pass running now (one at a time), or null. */
  running(): number | null {
    if (!fs.existsSync(this.markerDir())) return null;
    return fs.readdirSync(this.markerDir()).map(Number).find((n) => Number.isInteger(n) && n > 0 && this.alive(n)) ?? null;
  }

  async start(): Promise<number> {
    if (!this.startSession) throw new PmError(msg('session.unknownTool', { tool: 'pm' }), 500);
    const cur = this.running();
    if (cur) return cur;
    const id = await this.startSession(pmPrompt(this.port, this.repo));
    fs.mkdirSync(this.markerDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(this.markerDir(), String(id)), new Date().toISOString(), { mode: 0o600 });
    return id;
  }

  /** Open first, by impact; then decided ones. */
  list(): Proposal[] {
    return this.db.prepare("SELECT * FROM pm_proposals ORDER BY status = 'open' DESC, impact DESC, id DESC LIMIT 200").all() as unknown as Proposal[];
  }

  propose(terminal: number, a: Record<string, unknown>): string {
    const s = (k: string, max: number) => String(a[k] ?? '').trim().slice(0, max);
    const title = s('title', 200);
    const impact = Math.max(1, Math.min(5, Math.round(Number(a.impact) || 1)));
    if (!title || !s('detail', 10)) throw new PmError(msg('pm.fieldsRequired'));
    const filed = (this.db.prepare('SELECT COUNT(*) AS n FROM pm_proposals WHERE terminal = ?').get(terminal) as { n: number }).n;
    if (filed >= MAX_PROPOSALS) throw new PmError(msg('pm.tooMany', { max: MAX_PROPOSALS }));
    const r = this.db.prepare('INSERT INTO pm_proposals (created_at, title, detail, evidence, impact, terminal) VALUES (?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), title, s('detail', 2000), s('evidence', 2000), impact, terminal);
    const id = Number(r.lastInsertRowid);
    if (a.needs_decision === false) { void this.decide(id, true).catch(() => {}); return `Proposal #${id} went to the Maintainer to build.`; }
    return `Proposal #${id} is in the Maintainer's queue for the user to decide.`;
  }

  signals(): object {
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10);
    return {
      feedback_open: this.feedback(),
      page_views_14d: this.db.prepare('SELECT view, SUM(n) AS opens FROM page_views WHERE day >= ? GROUP BY view ORDER BY opens DESC').all(since),
      sessions: this.sessions(),
      earlier_proposals: this.list().map((p) => ({ id: p.id, title: p.title, status: p.status })),
    };
  }

  async decide(id: number, accept: boolean): Promise<void> {
    const p = this.db.prepare('SELECT * FROM pm_proposals WHERE id = ?').get(id) as Proposal | undefined;
    if (!p) throw new PmError(msg('pm.notFound'), 404);
    if (p.status !== 'open') throw new PmError(msg('pm.decided', { id: String(id), status: p.status }), 409);
    if (accept) {
      if (!this.sendToMaintainer) throw new PmError(msg('session.unknownTool', { tool: 'pm' }), 500);
      await this.sendToMaintainer(`PM proposal #${id} accepted: ${p.title}. ${p.detail} Evidence: ${p.evidence} — build it (test, build, restart), commit, and say what changed.`);
    }
    this.db.prepare('UPDATE pm_proposals SET status = ?, decided_at = ? WHERE id = ?').run(accept ? 'accepted' : 'rejected', new Date().toISOString(), id);
  }
}
