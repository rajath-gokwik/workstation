// Data-source tables (DESIGN.md, Data sources), created idempotently in the console DB. No column ever holds a secret:
// passwords live in the Keychain under `keychain_account`.
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SourceInput, SourceRow } from './types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS data_sources (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, env TEXT NOT NULL CHECK (env IN ('prod','sandbox','local')),
  host TEXT, port INTEGER, db TEXT, user TEXT, ssh_host TEXT, ssh_user TEXT, options_json TEXT NOT NULL DEFAULT '{}',
  keychain_account TEXT NOT NULL UNIQUE, has_secret INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS data_conversations (
  id INTEGER PRIMARY KEY, source_ref TEXT NOT NULL, title TEXT NOT NULL, session_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS data_conversations_source ON data_conversations(source_ref, updated_at);
CREATE TABLE IF NOT EXISTS data_messages (
  id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
  query TEXT, history_id INTEGER, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS data_messages_conv ON data_messages(conversation_id);
CREATE TABLE IF NOT EXISTS query_history (
  id INTEGER PRIMARY KEY, source_ref TEXT NOT NULL, conversation_id INTEGER, query TEXT NOT NULL, kind TEXT NOT NULL,
  status TEXT NOT NULL, row_count INTEGER, truncated INTEGER, ms INTEGER, error TEXT, by_agent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS query_history_source ON query_history(source_ref, id);
`;

export interface ConversationRow { id: number; source_ref: string; title: string; session_id: string | null; created_at: string; updated_at: string }
export interface DataMessageRow { id: number; conversation_id: number; role: 'user' | 'assistant' | 'system'; text: string; query: string | null; history_id: number | null; created_at: string }
export interface HistoryRow {
  id: number; source_ref: string; conversation_id: number | null; query: string; kind: 'read' | 'write'; status: 'ok' | 'error' | 'refused';
  row_count: number | null; truncated: number | null; ms: number | null; error: string | null; by_agent: number; created_at: string;
}

export interface ActivityHour { ref: string; hour: string; ok: number; err: number }

const now = () => new Date().toISOString();

export class DataDb {
  constructor(readonly db: DatabaseSync) { db.exec(SCHEMA); }

  // ---- sources ----
  listSources(): SourceRow[] { return this.db.prepare('SELECT * FROM data_sources ORDER BY name COLLATE NOCASE, id').all() as unknown as SourceRow[]; }
  getSource(id: number): SourceRow | null { return (this.db.prepare('SELECT * FROM data_sources WHERE id = ?').get(id) as SourceRow | undefined) ?? null; }
  createSource(f: SourceInput): SourceRow {
    const t = now();
    const r = this.db.prepare(
      `INSERT INTO data_sources (name, type, env, host, port, db, user, ssh_host, ssh_user, options_json, keychain_account, has_secret, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(f.name, f.type, f.env, f.host, f.port, f.db, f.user, f.ssh_host, f.ssh_user, JSON.stringify(f.options), `source:${crypto.randomUUID()}`, t, t);
    return this.getSource(Number(r.lastInsertRowid))!;
  }
  updateSource(id: number, f: SourceInput): void {
    this.db.prepare(
      'UPDATE data_sources SET name = ?, type = ?, env = ?, host = ?, port = ?, db = ?, user = ?, ssh_host = ?, ssh_user = ?, options_json = ?, updated_at = ? WHERE id = ?',
    ).run(f.name, f.type, f.env, f.host, f.port, f.db, f.user, f.ssh_host, f.ssh_user, JSON.stringify(f.options), now(), id);
  }
  setHasSecret(id: number, has: boolean): void { this.db.prepare('UPDATE data_sources SET has_secret = ? WHERE id = ?').run(has ? 1 : 0, id); }
  deleteSource(id: number): void {
    const ref = String(id);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM data_messages WHERE conversation_id IN (SELECT id FROM data_conversations WHERE source_ref = ?)').run(ref);
      this.db.prepare('DELETE FROM data_conversations WHERE source_ref = ?').run(ref);
      this.db.prepare('DELETE FROM query_history WHERE source_ref = ?').run(ref);
      this.db.prepare('DELETE FROM data_sources WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // ---- conversations ----
  conversations(ref: string): ConversationRow[] {
    return this.db.prepare('SELECT * FROM data_conversations WHERE source_ref = ? ORDER BY updated_at DESC, id DESC LIMIT 50').all(ref) as unknown as ConversationRow[];
  }
  getConversation(id: number): ConversationRow | null { return (this.db.prepare('SELECT * FROM data_conversations WHERE id = ?').get(id) as ConversationRow | undefined) ?? null; }
  createConversation(ref: string, title = 'New conversation'): ConversationRow {
    const t = now();
    const r = this.db.prepare('INSERT INTO data_conversations (source_ref, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(ref, title, t, t);
    return this.getConversation(Number(r.lastInsertRowid))!;
  }
  updateConversation(id: number, f: Partial<Pick<ConversationRow, 'title' | 'session_id'>>): void {
    const keys = Object.keys(f);
    this.db.prepare(`UPDATE data_conversations SET ${[...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ')} WHERE id = ?`)
      .run(...(Object.values(f) as (string | null)[]), now(), id);
  }
  addMessage(conversationId: number, role: DataMessageRow['role'], text: string, query: string | null = null, historyId: number | null = null): DataMessageRow {
    const t = now();
    const r = this.db.prepare('INSERT INTO data_messages (conversation_id, role, text, query, history_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(conversationId, role, text, query, historyId, t);
    this.db.prepare('UPDATE data_conversations SET updated_at = ? WHERE id = ?').run(t, conversationId);
    return { id: Number(r.lastInsertRowid), conversation_id: conversationId, role, text, query, history_id: historyId, created_at: t };
  }
  messages(conversationId: number): DataMessageRow[] {
    return this.db.prepare('SELECT * FROM data_messages WHERE conversation_id = ? ORDER BY id').all(conversationId) as unknown as DataMessageRow[];
  }

  // ---- history ----
  addHistory(h: Omit<HistoryRow, 'id' | 'created_at'>): number {
    const r = this.db.prepare(
      'INSERT INTO query_history (source_ref, conversation_id, query, kind, status, row_count, truncated, ms, error, by_agent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(h.source_ref, h.conversation_id, h.query, h.kind, h.status, h.row_count, h.truncated, h.ms, h.error, h.by_agent, now());
    return Number(r.lastInsertRowid);
  }
  history(ref: string, limit = 100): HistoryRow[] {
    return this.db.prepare('SELECT * FROM query_history WHERE source_ref = ? ORDER BY id DESC LIMIT ?').all(ref, limit) as unknown as HistoryRow[];
  }
  /** The Data page's activity view: per source and UTC hour, ok vs failed queries since `since`; each source's latest 12 queries, newest first. */
  activity(since: string): { hours: ActivityHour[]; recent: Omit<HistoryRow, 'kind' | 'truncated'>[] } {
    return {
      hours: this.db.prepare(
        `SELECT source_ref AS ref, substr(created_at, 1, 13) AS hour, SUM(status = 'ok') AS ok, SUM(status <> 'ok') AS err
         FROM query_history WHERE created_at >= ? GROUP BY 1, 2 ORDER BY 2`,
      ).all(since) as unknown as ActivityHour[],
      recent: this.db.prepare(
        `SELECT id, source_ref, conversation_id, substr(query, 1, 400) AS query, status, row_count, ms, substr(error, 1, 300) AS error, by_agent, created_at
         FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY source_ref ORDER BY id DESC) AS n FROM query_history) WHERE n <= 12 ORDER BY id DESC`,
      ).all() as unknown as Omit<HistoryRow, 'kind' | 'truncated'>[],
    };
  }
  getHistory(id: number): HistoryRow | null { return (this.db.prepare('SELECT * FROM query_history WHERE id = ?').get(id) as HistoryRow | undefined) ?? null; }
}
