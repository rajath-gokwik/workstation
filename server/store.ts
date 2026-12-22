import { DatabaseSync } from 'node:sqlite';
import { canTransition, type State } from './states.ts';
import type { InvestigationResult } from './contract.ts';
import { channel } from './team.ts';

export type Source = 'jira' | 'health' | 'fire' | 'github';
/** The sources the watcher's collector reads (GitHub issues come from imported links instead). */
export type FeedSource = Exclude<Source, 'github'>;


export interface NewItem {
  /** The incident (root issue) this item belongs to; null = it starts its own. */
  parent_id?: number | null;
  source: Source;
  external_id: string;
  title: string;
  url?: string | null;
  created_at?: string | null;
  merchant?: string | null;
  raw_excerpt?: string | null;
  link_id?: number | null;
}

export interface IssueRow {
  id: number;
  ukey: string;
  source: Source;
  external_id: string;
  title: string;
  url: string | null;
  merchant: string | null;
  raw_excerpt: string | null;
  created_at: string | null;
  seen_at: string;
  updated_at: string;
  state: State;
  parent_id: number | null;
  state_note: string | null;
  /** The session's latest propose_reply (InvestigationResult JSON); inv_version counts them. */
  result_json: string | null;
  inv_version: number;
  draft_text: string | null;
  /** Wrap-up after `done`, typed into the issue's session: in_session | skipped | failed. */
  wrapup_status: WrapupStatus | null;
  /** inv_version the wrap-up belongs to — one wrap-up per issue per reply version. */
  wrapup_version: number | null;
  wrapup_error: string | null;
  /** Terminal id of the session that took this issue over (propose_reply/set_status with `issue` from another session):
   *  the wrap-up goes there, not to the issue's own session. */
  handled_by: number | null;
  /** GitHub issues: the imported link that brought it in (a Refresh re-reads that link). */
  link_id: number | null;
  /** Jira: created time of the ticket's last comment the console has seen (someone else's newer one = new activity). */
  last_comment_at: string | null;
  /** Jira: the ticket's status at the last check (a done issue whose ticket moves INTO Re-Open reopens, once). */
  jira_status: string | null;
}

/** A GitHub issues link Rajath imported: re-read on every Refresh. */
export interface LinkRow {
  id: number; url: string; repo: string; query: string | null; number: number | null; name: string;
  /** Issue numbers he left unticked: never added by later syncs. */
  skipped_json: string; added_at: string; last_sync_at: string | null; last_error: string | null;
}

export type WrapupStatus = 'in_session' | 'skipped' | 'failed';

/** The executor's step log on an issue (system messages). */
export interface MessageRow { id: number; owner_type: 'issue'; owner_id: number; role: 'system'; text: string; created_at: string }
export interface ApprovalRow {
  id: number; issue_id: number; action: string; target: string; text: string; inv_version: number; hash: string;
  approved_at: string; status: 'pending' | 'executing' | 'dry_run' | 'done' | 'partial' | 'refused' | 'failed' | 'needs_reconciliation';
  dry_run: number; result: string | null; executed_at: string | null;
  /** The card's draft when it was approved: differs from `text` when he edited it first (the twin learns from these). */
  draft?: string | null;
  /** Edit approvals: the approval whose posted comment this one replaces. */
  edits_approval_id?: number | null;
  /** JSON AttachFile[] (name, size, sha256) uploaded to the ticket before the comment; part of the hash. */
  attachments?: string | null;
}
export interface RunRow {
  id: number; kind: string; owner_type: string | null; owner_id: number | null; session_id: string | null;
  instance_id: string | null; pid: number | null;
  started_at: string; ended_at: string | null; status: string; cost_usd: number | null; num_turns: number | null;
  five_hour_before: number | null; five_hour_after: number | null; seven_day_before: number | null; seven_day_after: number | null;
  error: string | null;
}

const issuesTable = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY,
  ukey TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('jira','health','fire','github')),
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT, merchant TEXT, raw_excerpt TEXT, created_at TEXT,
  seen_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  state TEXT NOT NULL, state_note TEXT,
  result_json TEXT, inv_version INTEGER NOT NULL DEFAULT 0, draft_text TEXT,
  wrapup_status TEXT, wrapup_version INTEGER, wrapup_error TEXT,
  parent_id INTEGER,
  handled_by INTEGER,
  link_id INTEGER,
  last_comment_at TEXT,
  jira_status TEXT
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
${issuesTable('issues')}
CREATE INDEX IF NOT EXISTS issues_state ON issues(state);
CREATE INDEX IF NOT EXISTS issues_parent ON issues(parent_id);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, owner_type TEXT NOT NULL, owner_id INTEGER NOT NULL,
  role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_owner ON messages(owner_type, owner_id);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, issue_id INTEGER NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, text TEXT NOT NULL,
  inv_version INTEGER NOT NULL, hash TEXT NOT NULL, approved_at TEXT NOT NULL, status TEXT NOT NULL,
  dry_run INTEGER NOT NULL, result TEXT, executed_at TEXT, edits_approval_id INTEGER, attachments TEXT, draft TEXT
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, owner_type TEXT, owner_id INTEGER, session_id TEXT, instance_id TEXT, pid INTEGER,
  started_at TEXT NOT NULL, ended_at TEXT, status TEXT NOT NULL, cost_usd REAL, num_turns INTEGER,
  five_hour_before REAL, five_hour_after REAL, seven_day_before REAL, seven_day_after REAL, error TEXT
);
CREATE TABLE IF NOT EXISTS cursors (source TEXT PRIMARY KEY, cursor TEXT, last_success_at TEXT);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, repo TEXT NOT NULL, query TEXT, number INTEGER, name TEXT NOT NULL,
  skipped_json TEXT NOT NULL DEFAULT '[]', added_at TEXT NOT NULL, last_sync_at TEXT, last_error TEXT
);
`;

const now = () => new Date().toISOString();

export function issueKey(source: Source, externalId: string): string {
  return source === 'jira' ? `jira:${externalId}` : source === 'github' ? `github:${externalId}` : `slack:${channel(source).id}:${externalId}`;
}

export class Store {
  readonly db: DatabaseSync;
  /** Called after every committed transition (e.g. to start a wrap-up on `done`). */
  afterTransition: ((row: IssueRow, from: State) => void) | null = null;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    // Columns added after the table existed (CREATE TABLE IF NOT EXISTS leaves an old table as it is).
    const cols = new Set((this.db.prepare('PRAGMA table_info(issues)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('handled_by')) this.db.exec('ALTER TABLE issues ADD COLUMN handled_by INTEGER');
    if (!cols.has('link_id')) this.db.exec('ALTER TABLE issues ADD COLUMN link_id INTEGER');
    if (!cols.has('last_comment_at')) this.db.exec('ALTER TABLE issues ADD COLUMN last_comment_at TEXT');
    if (!cols.has('jira_status')) this.db.exec('ALTER TABLE issues ADD COLUMN jira_status TEXT');
    const acols = new Set((this.db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[]).map((c) => c.name));
    if (!acols.has('draft')) this.db.exec('ALTER TABLE approvals ADD COLUMN draft TEXT');
    this.allowGithubSource();
  }

  /** Old databases have CHECK (source IN ('jira','health','fire')); SQLite can't alter a CHECK, so copy into a new table. */
  private allowGithubSource(): void {
    const sql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'issues'").get() as { sql: string } | undefined)?.sql ?? '';
    if (sql.includes("'github'")) return;
    const cols = (this.db.prepare('PRAGMA table_info(issues)').all() as { name: string }[]).map((c) => c.name).join(', ');
    this.tx(() => {
      this.db.exec('DROP TABLE IF EXISTS issues_new');
      this.db.exec(issuesTable('issues_new'));
      this.db.exec(`INSERT INTO issues_new (${cols}) SELECT ${cols} FROM issues`);
      this.db.exec('DROP TABLE issues');
      this.db.exec('ALTER TABLE issues_new RENAME TO issues');
      this.db.exec('CREATE INDEX IF NOT EXISTS issues_state ON issues(state); CREATE INDEX IF NOT EXISTS issues_parent ON issues(parent_id);');
    });
  }

  close(): void { this.db.close(); }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // ---- meta ----
  getMeta<T>(k: string): T | null {
    const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined;
    return row ? (JSON.parse(row.v) as T) : null;
  }
  setMeta(k: string, v: unknown): void {
    this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
  }

  // ---- issues ----
  /** Inserts the item if its unique key is new. Returns the new row id, or null for a duplicate. */
  insertIssue(item: NewItem, initialState: 'new' | 'not_ours' | 'joined' = 'new', note: string | null = null): number | null {
    const t = now();
    const r = this.db.prepare(
      `INSERT OR IGNORE INTO issues (ukey, source, external_id, title, url, merchant, raw_excerpt, created_at, seen_at, updated_at, state, state_note, parent_id, link_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(issueKey(item.source, item.external_id), item.source, item.external_id, item.title, item.url ?? null,
      item.merchant ?? null, item.raw_excerpt ?? null, item.created_at ?? null, t, t, initialState, note, item.parent_id ?? null, item.link_id ?? null);
    return r.changes > 0 ? Number(r.lastInsertRowid) : null;
  }

  getIssue(id: number): IssueRow | null {
    return (this.db.prepare('SELECT * FROM issues WHERE id = ?').get(id) as IssueRow | undefined) ?? null;
  }

  listIssues(): IssueRow[] {
    return this.db.prepare('SELECT * FROM issues ORDER BY COALESCE(created_at, seen_at) DESC').all() as unknown as IssueRow[];
  }

  /** Oldest queued issues first. */
  queuedIssues(limit: number): IssueRow[] {
    // Incident members never get a session of their own: the incident's session answers them.
    return this.db.prepare("SELECT * FROM issues WHERE state = 'new' AND parent_id IS NULL ORDER BY seen_at, id LIMIT ?").all(limit) as unknown as IssueRow[];
  }

  setJiraStatus(id: number, status: string): void { this.db.prepare('UPDATE issues SET jira_status = ? WHERE id = ?').run(status, id); }
  setLastCommentAt(id: number, at: string): void { this.db.prepare('UPDATE issues SET last_comment_at = ? WHERE id = ?').run(at, id); }

  findIssue(source: Source, externalId: string): IssueRow | null {
    return (this.db.prepare('SELECT * FROM issues WHERE ukey = ?').get(issueKey(source, externalId)) as IssueRow | undefined) ?? null;
  }

  /** Items that joined this incident, oldest first. */
  children(parentId: number): IssueRow[] {
    return this.db.prepare('SELECT * FROM issues WHERE parent_id = ? ORDER BY COALESCE(created_at, seen_at), id').all(parentId) as unknown as IssueRow[];
  }

  /** The incident root for an issue (itself when it isn't a member). */
  rootOf(id: number): IssueRow | null {
    const i = this.getIssue(id);
    if (!i) return null;
    return i.parent_id ? this.getIssue(i.parent_id) ?? i : i;
  }

  /**
   * Incidents new items may join: roots that are still open, or closed in the last `hours` (a late alert for the same
   * event still belongs there). Newest first.
   */
  openIncidents(hours = 6): IssueRow[] {
    const since = new Date(Date.now() - hours * 3_600_000).toISOString();
    return this.db.prepare(`SELECT * FROM issues WHERE parent_id IS NULL AND state NOT IN ('not_ours', 'joined')
      AND (state != 'done' OR updated_at >= ?) ORDER BY COALESCE(created_at, seen_at) DESC LIMIT 30`).all(since) as unknown as IssueRow[];
  }

  /** Marks an incident member as covered by the incident (any state but an approval in flight). */
  forceState(id: number, state: 'joined', note: string | null): void {
    const r = this.db.prepare("UPDATE issues SET state = ?, state_note = ?, updated_at = ? WHERE id = ? AND state NOT IN ('approved', 'needs_reconciliation')").run(state, note, now(), id);
    if (!r.changes) throw new Error('an approval is in flight for this item');
  }

  setParent(id: number, parentId: number | null): void {
    this.db.prepare('UPDATE issues SET parent_id = ?, updated_at = ? WHERE id = ?').run(parentId, now(), id);
  }

  /**
   * Moves an issue to `to` if the transition is allowed from its current state.
   * Compare-and-set on the current state so two callers can't both win.
   */
  transition(id: number, to: State, note: string | null = null, extra: Partial<Pick<IssueRow, 'result_json' | 'draft_text' | 'inv_version'>> = {}): IssueRow {
    const from = this.getIssue(id)?.state;
    const row = this.transitionTx(id, to, note, extra);
    if (from && this.afterTransition) this.afterTransition(row, from);
    return row;
  }

  private transitionTx(id: number, to: State, note: string | null, extra: Partial<IssueRow>): IssueRow {
    return this.tx(() => {
      const cur = this.getIssue(id);
      if (!cur) throw new Error(`issue ${id} not found`);
      if (!canTransition(cur.state, to)) throw new TransitionError(cur.state, to);
      const sets = ['state = ?', 'state_note = ?', 'updated_at = ?'];
      const vals: (string | number | null)[] = [to, note, now()];
      for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = ?`); vals.push(v as string | number | null); }
      const r = this.db.prepare(`UPDATE issues SET ${sets.join(', ')} WHERE id = ? AND state = ?`).run(...vals, id, cur.state);
      if (r.changes !== 1) throw new TransitionError(cur.state, to);
      return this.getIssue(id)!;
    });
  }

  updateIssue(id: number, fields: Partial<Pick<IssueRow, 'draft_text' | 'state_note' | 'merchant' | 'result_json' | 'inv_version'>>): void {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    this.db.prepare(`UPDATE issues SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...(Object.values(fields) as (string | null)[]), now(), id);
  }

  setHandledBy(id: number, terminalId: number | null): void {
    this.db.prepare('UPDATE issues SET handled_by = ? WHERE id = ?').run(terminalId, id);
  }

  handledBy(terminalId: number): IssueRow[] {
    return this.db.prepare('SELECT * FROM issues WHERE handled_by = ? ORDER BY id').all(terminalId) as unknown as IssueRow[];
  }

  setWrapup(id: number, f: { status: WrapupStatus | null; version: number | null; error: string | null }): void {
    this.db.prepare('UPDATE issues SET wrapup_status = ?, wrapup_version = ?, wrapup_error = ? WHERE id = ?').run(f.status, f.version, f.error, id);
  }

  /** Drops raw source text older than `days`. */
  purgeOld(days: number): void {
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    this.db.prepare('UPDATE issues SET raw_excerpt = NULL WHERE updated_at < ?').run(cutoff);
  }

  // ---- messages ----
  addMessage(ownerType: 'issue', ownerId: number, role: MessageRow['role'], text: string): MessageRow {
    const t = now();
    const r = this.db.prepare('INSERT INTO messages (owner_type, owner_id, role, text, created_at) VALUES (?, ?, ?, ?, ?)').run(ownerType, ownerId, role, text, t);
    return { id: Number(r.lastInsertRowid), owner_type: ownerType, owner_id: ownerId, role, text, created_at: t };
  }
  messages(ownerType: 'issue', ownerId: number): MessageRow[] {
    return this.db.prepare('SELECT * FROM messages WHERE owner_type = ? AND owner_id = ? ORDER BY id').all(ownerType, ownerId) as unknown as MessageRow[];
  }

  // ---- approvals ----
  insertApproval(a: Omit<ApprovalRow, 'id' | 'approved_at' | 'status' | 'result' | 'executed_at'>): ApprovalRow {
    const r = this.db.prepare(
      `INSERT INTO approvals (issue_id, action, target, text, inv_version, hash, approved_at, status, dry_run, edits_approval_id, attachments, draft)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    ).run(a.issue_id, a.action, a.target, a.text, a.inv_version, a.hash, now(), a.dry_run, a.edits_approval_id ?? null, a.attachments ?? null, a.draft ?? null);
    return this.getApproval(Number(r.lastInsertRowid))!;
  }
  getApproval(id: number): ApprovalRow | null {
    return (this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as ApprovalRow | undefined) ?? null;
  }
  approvals(issueId: number): ApprovalRow[] {
    return this.db.prepare('SELECT * FROM approvals WHERE issue_id = ? ORDER BY id').all(issueId) as unknown as ApprovalRow[];
  }
  approvalsByStatus(status: ApprovalRow['status']): ApprovalRow[] {
    return this.db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY id').all(status) as unknown as ApprovalRow[];
  }
  /** Claims a pending approval for execution; false if someone else already did. */
  claimApproval(id: number): boolean {
    return Number(this.db.prepare("UPDATE approvals SET status = 'executing' WHERE id = ? AND status = 'pending'").run(id).changes) === 1;
  }
  finishApproval(id: number, status: ApprovalRow['status'], result: unknown): void {
    this.db.prepare('UPDATE approvals SET status = ?, result = ?, executed_at = ? WHERE id = ?').run(status, JSON.stringify(result), now(), id);
  }

  // ---- runs ----
  startRun(r: { kind: string; owner_type?: string | null; owner_id?: number | null; instance_id?: string | null; five_hour_before: number | null; seven_day_before: number | null }): number {
    const res = this.db.prepare(
      "INSERT INTO runs (kind, owner_type, owner_id, instance_id, started_at, status, five_hour_before, seven_day_before) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)",
    ).run(r.kind, r.owner_type ?? null, r.owner_id ?? null, r.instance_id ?? null, now(), r.five_hour_before, r.seven_day_before);
    return Number(res.lastInsertRowid);
  }
  setRunPid(id: number, pid: number | null): void {
    this.db.prepare('UPDATE runs SET pid = ? WHERE id = ?').run(pid, id);
  }
  /** Runs still marked running by an earlier server instance. */
  staleRunningRuns(instanceId: string): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE status = 'running' AND (instance_id IS NULL OR instance_id != ?)").all(instanceId) as unknown as RunRow[];
  }
  markRunInterrupted(id: number): void {
    this.db.prepare("UPDATE runs SET status = 'interrupted', ended_at = ? WHERE id = ? AND status = 'running'").run(now(), id);
  }
  endRun(id: number, r: { status: string; session_id: string | null; cost_usd: number | null; num_turns: number | null; five_hour_after: number | null; seven_day_after: number | null; error: string | null }): void {
    this.db.prepare(
      'UPDATE runs SET ended_at = ?, status = ?, session_id = ?, cost_usd = ?, num_turns = ?, five_hour_after = ?, seven_day_after = ?, error = ? WHERE id = ?',
    ).run(now(), r.status, r.session_id, r.cost_usd, r.num_turns, r.five_hour_after, r.seven_day_after, r.error, id);
  }
  /** Sum of the console's own 7-day utilisation deltas over the last 7 days (0..1). */
  /**
   * The console's part of the current 7-day window. Counts only runs since the window began (its reset time minus 7
   * days), never more than the window's whole use: a rolling 7 days kept pre-reset runs and read 81% when the account
   * was at 26% (5 Dec).
   */
  consoleSevenDayShare(): number {
    const u = this.getMeta<{ seven_day?: { utilization?: number; resetsAt?: number | null } }>('usage')?.seven_day;
    const rolling = Date.now() - 7 * 864e5;
    const live = u?.resetsAt && u.resetsAt * 1000 > Date.now();
    const since = new Date(live ? Math.max(rolling, u.resetsAt! * 1000 - 7 * 864e5) : rolling).toISOString();
    const row = this.db.prepare(
      `SELECT COALESCE(SUM(MAX(seven_day_after - seven_day_before, 0)), 0) AS s FROM runs
       WHERE started_at >= ? AND seven_day_after IS NOT NULL AND seven_day_before IS NOT NULL`,
    ).get(since) as { s: number };
    return live && typeof u.utilization === 'number' ? Math.min(row.s, u.utilization) : row.s;
  }
  lastRun(): RunRow | null {
    return (this.db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT 1').get() as RunRow | undefined) ?? null;
  }

  // ---- imported GitHub links ----
  links(): LinkRow[] { return this.db.prepare('SELECT * FROM links ORDER BY id').all() as unknown as LinkRow[]; }
  link(id: number): LinkRow | null { return (this.db.prepare('SELECT * FROM links WHERE id = ?').get(id) as LinkRow | undefined) ?? null; }
  linkByUrl(url: string): LinkRow | null { return (this.db.prepare('SELECT * FROM links WHERE url = ?').get(url) as LinkRow | undefined) ?? null; }
  addLink(l: { url: string; repo: string; query: string | null; number: number | null; name: string; skipped: number[] }): LinkRow {
    const prior = this.linkByUrl(l.url);
    if (prior) {
      this.db.prepare('UPDATE links SET skipped_json = ? WHERE id = ?').run(JSON.stringify(l.skipped), prior.id);
      return this.link(prior.id)!;
    }
    const r = this.db.prepare('INSERT INTO links (url, repo, query, number, name, skipped_json, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(l.url, l.repo, l.query, l.number, l.name, JSON.stringify(l.skipped), now());
    return this.link(Number(r.lastInsertRowid))!;
  }
  linkSynced(id: number, error: string | null): void {
    if (error) this.db.prepare('UPDATE links SET last_error = ? WHERE id = ?').run(error, id);
    else this.db.prepare('UPDATE links SET last_sync_at = ?, last_error = NULL WHERE id = ?').run(now(), id);
  }
  /** Stops syncing a link; its issues stay. */
  removeLink(id: number): void { this.db.prepare('DELETE FROM links WHERE id = ?').run(id); }
  issuesOfLink(id: number): IssueRow[] { return this.db.prepare('SELECT * FROM issues WHERE link_id = ?').all(id) as unknown as IssueRow[]; }

  // ---- cursors ----
  getCursor(source: Source): { cursor: string | null; last_success_at: string | null } {
    return (this.db.prepare('SELECT cursor, last_success_at FROM cursors WHERE source = ?').get(source) as { cursor: string | null; last_success_at: string | null } | undefined)
      ?? { cursor: null, last_success_at: null };
  }
  setCursor(source: Source, cursor: string | null): void {
    this.db.prepare(
      'INSERT INTO cursors (source, cursor, last_success_at) VALUES (?, ?, ?) ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, last_success_at = excluded.last_success_at',
    ).run(source, cursor, now());
  }
  allCursors(): { source: string; cursor: string | null; last_success_at: string | null }[] {
    return this.db.prepare('SELECT * FROM cursors').all() as unknown as { source: string; cursor: string | null; last_success_at: string | null }[];
  }

  result(issue: IssueRow): InvestigationResult | null {
    return issue.result_json ? (JSON.parse(issue.result_json) as InvestigationResult) : null;
  }
}

export class TransitionError extends Error {
  constructor(readonly from: State, readonly to: State) {
    super(`cannot move from ${from} to ${to}`);
  }
}
