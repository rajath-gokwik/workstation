// One brain: facts every session reads and writes (brain_search / brain_write). A fact says what is true (how a system
// behaves, where something lives, a migration's state); how to work belongs in a skill. Each fact keeps where it came
// from and when, and has one topic: a topic id from Atlas or `general` (every new session gets the general ones). Text is
// redacted before it is stored. A fact that corrects an older one names it in `replaces`, and the Scribe retires facts
// that stopped being true: either way the old one stays for history but no longer comes back.
import type { DatabaseSync } from 'node:sqlite';
import { redact } from './feedback/redact.ts';
import { msg } from './messages.ts';

export interface Fact { id: number; at: string; text: string; source: string; tags: string; topic: string; by: string; replaced_by: number | null; retired_at: string | null }
/** A current fact as Atlas and the Briefer show it: `replaces` = the fact it corrected, if any. */
export type LiveFact = Pick<Fact, 'id' | 'at' | 'text' | 'source' | 'topic' | 'by'> & { replaces: number | null };

const MAX_TEXT = 1000;
const LIMIT = 15;
const LIVE = 'replaced_by IS NULL AND retired_at IS NULL';
/** A topic id as written: lowercase words joined by hyphens; empty when nothing usable is left. */
export const topicId = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

export class Brain {
  /** Set in app.ts: a new or changed fact (Atlas re-indexes). */
  onWrite: () => void = () => {};
  /** Set in app.ts: the Atlas topic a fact's text names, when the writer gave none. */
  guessTopic: (text: string) => string | null = () => null;
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS brain_facts (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '',
      by TEXT NOT NULL, replaced_by INTEGER)`);
    for (const col of ["topic TEXT NOT NULL DEFAULT 'general'", 'retired_at TEXT']) {
      try { db.exec(`ALTER TABLE brain_facts ADD COLUMN ${col}`); } catch { /* already there */ }
    }
  }

  /** Current facts matching the most query words (text, topic, tags or source), newest first among equals; empty = newest. */
  search(query: string): Pick<Fact, 'id' | 'at' | 'text' | 'source' | 'topic'>[] {
    const words = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((w) => w.length >= 3))].slice(0, 8);
    const live = this.db.prepare(`SELECT id, at, text, source, tags, topic FROM brain_facts WHERE ${LIVE} ORDER BY id DESC`).all() as unknown as Fact[];
    const out = (f: Fact) => ({ id: f.id, at: f.at, text: f.text, source: f.source, topic: f.topic });
    if (!words.length) return live.slice(0, LIMIT).map(out);
    return live
      .map((f) => { const hay = `${f.text} ${f.topic} ${f.tags} ${f.source}`.toLowerCase(); return { f, n: words.filter((w) => hay.includes(w)).length }; })
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, LIMIT)
      .map((x) => out(x.f));
  }

  /** Every current fact, newest first, with the fact each one corrected. */
  facts(): LiveFact[] {
    return this.db.prepare(`SELECT f.id, f.at, f.text, f.source, f.topic, f.by, (SELECT o.id FROM brain_facts o WHERE o.replaced_by = f.id ORDER BY o.id DESC LIMIT 1) AS replaces
      FROM brain_facts f WHERE f.replaced_by IS NULL AND f.retired_at IS NULL ORDER BY f.id DESC`).all() as unknown as LiveFact[];
  }

  /** How many facts are current. */
  count(): number { return (this.db.prepare(`SELECT COUNT(*) AS n FROM brain_facts WHERE ${LIVE}`).get() as { n: number }).n; }

  write(by: string, args: Record<string, unknown>): { id: number } {
    const text = redact(String(args.text ?? '').trim()).slice(0, MAX_TEXT);
    const source = redact(String(args.source ?? '').trim()).slice(0, 300);
    if (!text || !source) throw new Error(msg('brain.needsSource'));
    const tags = redact((Array.isArray(args.tags) ? args.tags.map(String) : []).join(', ')).slice(0, 200);
    const topic = topicId(args.topic) || this.guessTopic(text) || 'general';
    const same = this.db.prepare(`SELECT id FROM brain_facts WHERE text = ? AND ${LIVE}`).get(text) as { id: number } | undefined;
    if (same) return same;
    const id = Number(this.db.prepare('INSERT INTO brain_facts (at, text, source, tags, by, topic) VALUES (?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), text, source, tags, by, topic).lastInsertRowid);
    const old = Number(args.replaces);
    if (Number.isInteger(old) && old > 0) this.db.prepare('UPDATE brain_facts SET replaced_by = ? WHERE id = ? AND replaced_by IS NULL').run(id, old);
    this.onWrite();
    return { id };
  }

  /** The Scribe: a fact that is no longer true leaves search and briefings (kept for history; `restore` undoes it). */
  retire(id: number): boolean {
    const ok = this.db.prepare(`UPDATE brain_facts SET retired_at = ? WHERE id = ? AND ${LIVE}`).run(new Date().toISOString(), id).changes > 0;
    if (ok) this.onWrite();
    return ok;
  }

  restore(id: number): void { this.db.prepare('UPDATE brain_facts SET retired_at = NULL WHERE id = ?').run(id); this.onWrite(); }

  /** The Scribe settles a topic a session made up: its facts move to a real topic (or `general`). */
  retopic(from: string, to: string): number {
    const n = Number(this.db.prepare('UPDATE brain_facts SET topic = ? WHERE topic = ?').run(topicId(to) || 'general', from).changes);
    if (n) this.onWrite();
    return n;
  }

  /** Topic ids facts use, with how many current facts each has. */
  topicsInUse(): Map<string, number> {
    return new Map((this.db.prepare(`SELECT topic, COUNT(*) AS n FROM brain_facts WHERE ${LIVE} GROUP BY topic`).all() as { topic: string; n: number }[]).map((r) => [r.topic, r.n]));
  }

  tool(by: string, tool: string, args: Record<string, unknown>): unknown {
    return tool === 'brain_search' ? this.search(String(args.query ?? '')) : this.write(by, args);
  }
}
