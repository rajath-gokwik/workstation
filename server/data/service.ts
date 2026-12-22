// Data sources: CRUD (secrets → Keychain), connections (tunnel + driver), guarded query execution and history.
import crypto from 'node:crypto';
import { bus } from '../events.ts';
import type { Ctx } from '../runs.ts';
import { cliCommand } from './cli.ts';
import { dataConfig } from './config.ts';
import { DataDb } from './db.ts';
import { openDriver, safeIdent, withTimeout, type Driver } from './drivers/index.ts';
import { guardQuery, type GuardResult } from './guard.ts';
import * as keychain from './keychain.ts';
import { maskResult } from './mask.ts';
import { certHint, checkCaPath, hostCaFiles } from './tls.ts';
import { Tunnels } from './tunnel.ts';
import {
  DataError, DEFAULT_PORT, ENVS, SOURCE_TYPES, type ColumnInfo, type QueryResult, type SourceInput, type SourceOptions, type SourceRow,
  type SourceHealth, type SourceView, type TableInfo,
} from './types.ts';
import { msg } from '../messages.ts';

const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const USER = /^[^\s'"`\\;]{1,128}$/;

/** Validates and normalises form input. Throws DataError with a plain message. */
export function parseInput(body: unknown): SourceInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (k: string, max = 255): string | null => {
    const v = b[k];
    if (v == null || v === '') return null;
    if (typeof v !== 'string') throw new DataError(`${k} must be text.`);
    const t = v.trim();
    if (t.length > max) throw new DataError(`${k} is too long.`);
    return t || null;
  };
  const name = str('name', 80);
  if (!name) throw new DataError('Give the source a name.');
  const type = b.type as SourceInput['type'];
  if (!SOURCE_TYPES.includes(type)) throw new DataError('Pick a type.');
  const env = b.env as SourceInput['env'];
  if (!ENVS.includes(env)) throw new DataError('Pick an environment: prod, sandbox or local.');
  const host = str('host');
  const db = str('db', 1024);
  const user = str('user', 128);
  const ssh_host = str('ssh_host');
  const ssh_user = str('ssh_user', 64);
  let port: number | null = null;
  if (b.port != null && b.port !== '') {
    port = Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DataError('Port must be 1-65535.');
  }
  const o = (b.options ?? {}) as Record<string, unknown>;
  const options: SourceOptions = {};
  if (typeof o.tls === 'boolean') options.tls = o.tls;
  if (o.sshPort != null && o.sshPort !== '') {
    const sp = Number(o.sshPort);
    if (!Number.isInteger(sp) || sp < 1 || sp > 65535) throw new DataError('SSH port must be 1-65535.');
    options.sshPort = sp;
  }
  for (const k of ['catalog', 'schema', 'authSource'] as const) {
    const v = o[k];
    if (v != null && v !== '') {
      if (typeof v !== 'string' || !/^[A-Za-z0-9_$-]{1,128}$/.test(v)) throw new DataError(`${k} must be a plain name.`);
      options[k] = v;
    }
  }
  if (typeof o.srv === 'boolean') options.srv = o.srv;
  if (o.trustSelfSigned === true) {
    if (env === 'prod') throw new DataError('Prod sources must verify certificates — "Trust self-signed certificate" is only for sandbox or local.');
    options.trustSelfSigned = true;
  }
  if (o.caPath != null && o.caPath !== '') {
    if (typeof o.caPath !== 'string' || o.caPath.length > 1024) throw new DataError('CA certificate path must be text.');
    const c = checkCaPath(o.caPath);
    if (c.error) throw new DataError(c.error);
    options.caPath = c.path;
  }

  if (type === 'sqlite') {
    if (!db) throw new DataError('Give the path of the SQLite file.');
    if (ssh_host) throw new DataError('Local SQLite files cannot use an SSH tunnel.');
    return { name, type, env, host: null, port: null, db, user: null, ssh_host: null, ssh_user: null, options: {} };
  }
  if (!host) throw new DataError('Give the host.');
  if (!HOST.test(host)) throw new DataError('Host must be a plain host name (no scheme, path or spaces).');
  if (user && !USER.test(user)) throw new DataError('User has characters that are not allowed.');
  if (ssh_host && !HOST.test(ssh_host)) throw new DataError('SSH host must be a plain host name.');
  if (ssh_user && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ssh_user)) throw new DataError('SSH user must be a plain user name.');
  if (ssh_user && !ssh_host) throw new DataError('Give the SSH host for the tunnel.');
  if (ssh_host && options.srv) throw new DataError('MongoDB SRV lookups cannot go through an SSH tunnel.');
  return { name, type, env, host, port: port ?? DEFAULT_PORT[type], db, user, ssh_host, ssh_user, options };
}

const opts = (r: SourceRow): SourceOptions => { try { return JSON.parse(r.options_json) as SourceOptions; } catch { return {}; } };
const inputOf = (r: SourceRow): SourceInput => ({ name: r.name, type: r.type, env: r.env, host: r.host, port: r.port, db: r.db, user: r.user, ssh_host: r.ssh_host, ssh_user: r.ssh_user, options: opts(r) });

export function viewOf(r: SourceRow): SourceView {
  return {
    ref: String(r.id), name: r.name, type: r.type, env: r.env, host: r.host, port: r.port, db: r.db, user: r.user,
    ssh_host: r.ssh_host, ssh_user: r.ssh_user, options: opts(r), has_secret: !!r.has_secret,
    cli: cliCommand(inputOf(r), r.has_secret ? r.keychain_account : null), created_at: r.created_at,
  };
}

export interface Resolved { row: SourceRow; view: SourceView }

export interface RunRequest {
  query: string; conversationId?: number | null; confirm?: string | null; byAgent?: boolean;
  /** A console session's data_query: the source's env decides (prod reads only — the guard refuses writes there; sandbox/local
   *  writes run without the UI confirm), rows are not masked, short timeout. */
  session?: boolean;
}

/** Session data tools: every query gets this timeout (seconds), whatever data.timeoutSec says. */
export const SESSION_TIMEOUT_SEC = 10;

/** After a failed connection, the source fails at once for this long (seconds) instead of waiting out the connect timeout again. */
export const UNREACHABLE_HOLD_SEC = 30;

/** A connection-level failure (nothing reached the database), as opposed to an error the database returned. */
export function isConnectFailure(m: string): boolean {
  return /timeout expired|connection timeout|Connection terminated|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ECONNRESET|getaddrinfo|Connection is closed|connect ETIMEDOUT|socket hang up|Timed out after \d+ ?ms|Operation timed out/i.test(m);
}
export interface RunResponse { historyId: number; result: QueryResult; guard: GuardResult }

/** The confirm token for a write: binds the click to this exact query on this source. */
export const confirmToken = (ref: string, statement: string) => crypto.createHash('sha256').update(`${ref}\n${statement}`).digest('hex').slice(0, 32);

export class DataService {
  readonly db: DataDb;
  readonly tunnels: Tunnels;
  private results = new Map<number, QueryResult>();
  private schemaCache = new Map<string, { at: number; tables: TableInfo[] }>();

  constructor(private ctx: Ctx) {
    this.db = new DataDb(ctx.store.db);
    this.tunnels = new Tunnels(dataConfig(ctx).tunnelIdleMinutes * 60_000);
  }

  limits() { const c = dataConfig(this.ctx); return { rowCap: c.rowCap, timeoutSec: c.timeoutSec }; }

  // ---------------------------------------------------------------- sources

  listSources(): { sources: SourceView[] } {
    return { sources: this.db.listSources().map((r) => ({ ...viewOf(r), health: this.health.get(r.id) ?? null })) };
  }

  resolve(ref: string): Resolved {
    const id = Number(ref);
    const row = Number.isInteger(id) && id > 0 ? this.db.getSource(id) : null;
    if (!row) throw new DataError('No such source.', 404);
    return { row, view: viewOf(row) };
  }

  async create(input: SourceInput, password: string | null): Promise<SourceView> {
    if (password) { const bad = keychain.validSecret(password); if (bad) throw new DataError(bad); }
    const row = this.db.createSource(input);
    if (password) {
      try { await keychain.setSecret(row.keychain_account, password); }
      catch (e) { this.db.deleteSource(row.id); throw new DataError((e as Error).message, 500); }
      this.db.setHasSecret(row.id, true);
    }
    bus.publish({ type: 'data', what: 'sources' });
    return viewOf(this.db.getSource(row.id)!);
  }

  /** `password`: a new value replaces the Keychain item; '' removes it; null keeps it. */
  async update(id: number, input: SourceInput, password: string | null): Promise<SourceView> {
    const row = this.db.getSource(id);
    if (!row) throw new DataError('No such source.', 404);
    if (password) {
      const bad = keychain.validSecret(password);
      if (bad) throw new DataError(bad);
      try { await keychain.setSecret(row.keychain_account, password); } catch (e) { throw new DataError((e as Error).message, 500); }
      this.db.setHasSecret(id, true);
    } else if (password === '') {
      await keychain.deleteSecret(row.keychain_account);
      this.db.setHasSecret(id, false);
    }
    this.db.updateSource(id, input);
    this.schemaCache.delete(String(id));
    bus.publish({ type: 'data', what: 'sources' });
    return viewOf(this.db.getSource(id)!);
  }

  async remove(id: number): Promise<void> {
    const row = this.db.getSource(id);
    if (!row) throw new DataError('No such source.', 404);
    await keychain.deleteSecret(row.keychain_account);
    this.db.deleteSource(id);
    this.schemaCache.delete(String(id));
    bus.publish({ type: 'data', what: 'sources' });
  }

  // ---------------------------------------------------------------- connections

  /** Opens a driver for a personal source (or unsaved form input), through its SSH tunnel when set. */
  private async open(input: SourceInput, password: string | null): Promise<Driver> {
    const timeoutMs = dataConfig(this.ctx).timeoutSec * 1000;
    let host = input.host ?? '';
    let port = input.port ?? DEFAULT_PORT[input.type] ?? 0;
    if (input.ssh_host && input.type !== 'sqlite') {
      port = await this.tunnels.get({ bastion: input.ssh_host, sshUser: input.ssh_user, sshPort: input.options.sshPort ?? null, host, port });
      host = '127.0.0.1';
    }
    const options = { ...input.options, hostCaFiles: hostCaFiles(input.host) }; // Amazon RDS bundle for *.rds.amazonaws.com
    return withTimeout(openDriver({ type: input.type, env: input.env, host, port, db: input.db, user: input.user, password, options, timeoutMs }), timeoutMs + 5000);
  }

  /** Each source's last connection outcome (this server run): the Data page and data_sources show it. */
  readonly health = new Map<number, SourceHealth>();

  private markHealth(row: SourceRow, ok: boolean, error: string | null): SourceHealth {
    const prev = this.health.get(row.id);
    const at = new Date().toISOString();
    const h = { ok, at, error, last_ok_at: ok ? at : prev?.last_ok_at ?? null };
    this.health.set(row.id, h);
    if (prev?.ok !== ok) bus.publish({ type: 'data', what: 'sources' });
    return h;
  }

  /**
   * Opens the source, runs `fn`, closes. A connection that fails (VPN off, host down: #40–#50, #55, #78 — `select 1`
   * "timeout expired" for a whole session) says so plainly, and for 30 s after it the source fails at once instead of
   * every call waiting out the connect timeout. A statement timeout says the query, not the connection, was slow.
   */
  private async withDriver<T>(row: SourceRow, fn: (d: Driver) => Promise<T>): Promise<T> {
    const secret = row.has_secret ? await keychain.getSecret(row.keychain_account) : null;
    if (row.has_secret && secret == null) throw new DataError('The password for this source is missing from the Keychain — edit the source and enter it again.', 409);
    const last = (h: SourceHealth | undefined) => (h?.last_ok_at ? `Last worked ${h.last_ok_at.slice(0, 16).replace('T', ' ')} UTC.` : 'It has not connected since the console started.');
    const prev = this.health.get(row.id);
    const ago = prev && !prev.ok ? (Date.now() - Date.parse(prev.at)) / 1000 : Infinity;
    if (ago < UNREACHABLE_HOLD_SEC) {
      throw new DataError(msg('data.unreachableRecent', { name: row.name, ago: String(Math.round(ago)), reason: prev!.error ?? 'no answer', wait: String(Math.ceil(UNREACHABLE_HOLD_SEC - ago)), last: last(prev) }), 503);
    }
    let d: Driver;
    try {
      d = await this.open(inputOf(row), secret);
    } catch (e) {
      if (e instanceof DataError) throw e;
      const reason = certHint(row.host, keychain.scrub((e as Error).message || String(e), secret));
      // Anything that timed out while connecting is unreachable too; a bad password or a certificate is not.
      if (!isConnectFailure(reason) && !/timed out/i.test(reason)) throw new DataError(reason, 502);
      this.markHealth(row, false, reason);
      throw new DataError(msg('data.unreachable', { name: row.name, host: `${row.ssh_host ? `via ${row.ssh_host} → ` : ''}${row.host ?? 'local'}${row.port ? `:${row.port}` : ''}`, reason, last: last(prev) }), 503);
    }
    try {
      const out = await fn(d);
      this.markHealth(row, true, null);
      return out;
    } catch (e) {
      if (e instanceof DataError) throw e;
      const m = keychain.scrub((e as Error).message || String(e), secret);
      if (/canceling statement due to statement timeout|maximum statement execution time exceeded|Query execution was interrupted/i.test(m)) {
        this.markHealth(row, true, null);
        throw new DataError(msg('data.statementTimeout', { n: String(Math.round(this.lastTimeoutSec)) }), 504);
      }
      if (isConnectFailure(m)) this.markHealth(row, false, m);
      throw new DataError(certHint(row.host, m), 502);
    } finally { await d.close().catch(() => {}); }
  }

  /** The timeout of the query running now (for the statement-timeout message). */
  private lastTimeoutSec = SESSION_TIMEOUT_SEC;

  /** Test connection for an unsaved form (or a saved source's stored password when `existingId` is given and no new one is typed). */
  async test(input: SourceInput, password: string | null, existingId: number | null): Promise<{ ok: boolean; ms: number; note: string | null; error: string | null }> {
    let secret = password || null;
    if (!secret && existingId) {
      const row = this.db.getSource(existingId);
      if (row?.has_secret) secret = await keychain.getSecret(row.keychain_account);
    }
    const t0 = Date.now();
    try {
      const d = await this.open(input, secret);
      try {
        const note = await withTimeout(d.ping(), dataConfig(this.ctx).timeoutSec * 1000);
        if (existingId) { const row = this.db.getSource(existingId); if (row) this.markHealth(row, true, null); } // Test clears "can't connect"
        return { ok: true, ms: Date.now() - t0, note, error: null };
      } finally { await d.close().catch(() => {}); }
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, note: null, error: certHint(input.host, keychain.scrub((e as Error).message || String(e), secret)) };
    }
  }

  // ---------------------------------------------------------------- schema

  async tables(ref: string, fresh = false): Promise<TableInfo[]> {
    const r = this.resolve(ref);
    const c = this.schemaCache.get(ref);
    if (!fresh && c && Date.now() - c.at < 5 * 60_000) return c.tables;
    const tables = await this.withDriver(r.row, (d) => withTimeout(d.tables(), dataConfig(this.ctx).timeoutSec * 1000));
    this.schemaCache.set(ref, { at: Date.now(), tables });
    return tables;
  }

  async columns(ref: string, table: string): Promise<ColumnInfo[]> {
    if (typeof table !== 'string' || !table || table.length > 300) throw new DataError('Give a table name.');
    const r = this.resolve(ref);
    return this.withDriver(r.row, (d) => withTimeout(d.columns(table), dataConfig(this.ctx).timeoutSec * 1000));
  }

  // ---------------------------------------------------------------- queries

  guard(ref: string, query: string): GuardResult & { confirmToken: string | null } {
    const r = this.resolve(ref);
    const g = guardQuery(r.view.type, r.view.env, query, this.limits());
    return { ...g, confirmToken: g.ok && g.needsConfirm ? confirmToken(ref, g.statement) : null };
  }

  /**
   * Runs a query. Reads always run with session-level read-only. A write runs only on sandbox/local, only for a
   * person (never Claude's tool), and only with the confirm token for this exact statement.
   */
  async run(ref: string, req: RunRequest, rowCap = this.limits().rowCap): Promise<RunResponse> {
    const r = this.resolve(ref);
    const limits = { ...this.limits(), rowCap, ...(req.session ? { timeoutSec: SESSION_TIMEOUT_SEC } : {}) };
    const g = guardQuery(r.view.type, r.view.env, req.query, limits);
    const hist = (status: 'ok' | 'error' | 'refused', extra: { row_count?: number | null; truncated?: boolean; ms?: number | null; error?: string | null } = {}) => {
      const id = this.db.addHistory({
        source_ref: ref, conversation_id: req.conversationId ?? null, query: req.query.slice(0, 20_000), kind: g.kind, status,
        row_count: extra.row_count ?? null, truncated: extra.truncated ? 1 : 0, ms: extra.ms ?? null, error: extra.error ?? null, by_agent: req.byAgent ? 1 : 0,
      });
      bus.publish({ type: 'data', what: 'query', ref }); // the Data page's activity view updates live
      return id;
    };
    if (!g.ok) {
      hist('refused', { error: g.error });
      throw new DataError(g.error ?? 'Refused.', 403, { guard: g });
    }
    if (g.kind === 'write' && !req.session) {
      if (req.byAgent) { hist('refused', { error: 'Claude may only run reads' }); throw new DataError('Claude may only run read queries — writes need your confirm in the UI.', 403, { guard: g }); }
      const token = confirmToken(ref, g.statement);
      if (req.confirm !== token) throw new DataError('This query is not a read. Confirm to run it.', 409, { needsConfirm: true, confirmToken: token, guard: g });
    }

    const t0 = Date.now();
    try {
      const timeoutMs = limits.timeoutSec * 1000;
      this.lastTimeoutSec = limits.timeoutSec;
      const raw = await this.withDriver(r.row, (d) => withTimeout(d.run(g.statement, { readOnly: g.kind === 'read', rowCap, timeoutMs }), timeoutMs + 2000, () => { void d.close(); }));
      const result: QueryResult = { columns: raw.columns, rows: raw.rows, rowCount: raw.rows.length, truncated: raw.truncated, ms: Date.now() - t0, affected: raw.affected ?? null, notes: raw.notes };
      const historyId = hist('ok', { row_count: result.rowCount, truncated: result.truncated, ms: result.ms });
      this.remember(historyId, result);
      return { historyId, result, guard: g };
    } catch (e) {
      const msg = (e as Error).message || String(e);
      hist('error', { ms: Date.now() - t0, error: msg.slice(0, 2000) });
      throw e instanceof DataError ? e : new DataError(msg, 502);
    }
  }

  /** Claude's run_readonly_query: reads only (any env), smaller cap, PII-masked. */
  async agentQuery(ref: string, query: string, conversationId: number | null): Promise<QueryResult> {
    const { result } = await this.run(ref, { query, conversationId, byAgent: true }, dataConfig(this.ctx).agentRowCap);
    return maskResult(result);
  }

  /** A console session's data_query: unmasked, 500-row cap, 10 s, writes only where the source's env allows them. */
  async sessionQuery(ref: string, query: string): Promise<QueryResult> {
    return (await this.run(ref, { query, byAgent: true, session: true })).result;
  }

  /** Indexes of one table, so a session can write a query that uses them. */
  async indexes(ref: string, table: string): Promise<{ table: string; indexes: { name: string; definition: string }[]; notes: string[] }> {
    const r = this.resolve(ref);
    const type = r.view.type;
    if (!['postgres', 'mysql', 'sqlite', 'clickhouse'].includes(type)) throw new DataError(`Index listing isn't available for ${type} sources.`);
    let parts: string[];
    try { parts = safeIdent(table); } catch (e) { throw new DataError((e as Error).message, 400); }
    const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const o = { readOnly: true, rowCap: 500, timeoutMs: SESSION_TIMEOUT_SEC * 1000 };
    return this.withDriver(r.row, async (d) => {
      const run = (sql: string) => withTimeout(d.run(sql, o), o.timeoutMs + 2000, () => { void d.close(); });
      const name = parts.at(-1)!;
      const notes: string[] = [];
      let indexes: { name: string; definition: string }[] = [];
      if (type === 'postgres') {
        const schema = parts.length > 1 ? parts.at(-2)! : 'public';
        const x = await run(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = ${lit(schema)} AND tablename = ${lit(name)} ORDER BY indexname`);
        indexes = x.rows.map((row) => ({ name: String(row[0]), definition: String(row[1]) }));
        const est = await run(`SELECT c.reltuples::bigint FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${lit(schema)} AND c.relname = ${lit(name)}`);
        if (est.rows.length) notes.push(`~${String(est.rows[0][0])} rows (planner estimate)`);
      } else if (type === 'mysql') {
        const x = await run(`SHOW INDEX FROM ${parts.map((p) => `\`${p}\``).join('.')}`);
        const col = (n: string) => x.columns.findIndex((c) => c.toLowerCase() === n);
        const [k, c, u] = [col('key_name'), col('column_name'), col('non_unique')];
        const by = new Map<string, { cols: string[]; unique: boolean }>();
        for (const row of x.rows) {
          const e = by.get(String(row[k])) ?? { cols: [], unique: String(row[u]) === '0' };
          e.cols.push(String(row[c]));
          by.set(String(row[k]), e);
        }
        indexes = [...by].map(([n, e]) => ({ name: n, definition: `${e.unique ? 'UNIQUE ' : ''}(${e.cols.join(', ')})` }));
      } else if (type === 'sqlite') {
        const x = await run(`SELECT name, COALESCE(sql, '(automatic: primary key / unique)') FROM sqlite_master WHERE type = 'index' AND tbl_name = ${lit(name)} ORDER BY name`);
        indexes = x.rows.map((row) => ({ name: String(row[0]), definition: String(row[1]) }));
      } else {
        const db = parts.length > 1 ? lit(parts.at(-2)!) : 'currentDatabase()';
        const t = await run(`SELECT sorting_key, primary_key, partition_key FROM system.tables WHERE database = ${db} AND name = ${lit(name)}`);
        if (t.rows.length) {
          const [sk, pk, part] = t.rows[0].map(String);
          indexes.push({ name: 'ORDER BY', definition: sk }, { name: 'PRIMARY KEY', definition: pk });
          if (part) indexes.push({ name: 'PARTITION BY', definition: part });
        }
        const x = await run(`SELECT name, type, expr FROM system.data_skipping_indices WHERE database = ${db} AND table = ${lit(name)}`);
        indexes.push(...x.rows.map((row) => ({ name: String(row[0]), definition: `${String(row[1])} on ${String(row[2])}` })));
      }
      if (!indexes.length) notes.push('no indexes found (check the table name: data_tables)');
      return { table, indexes, notes };
    });
  }

  private remember(id: number, r: QueryResult): void {
    this.results.set(id, r);
    while (this.results.size > 30) this.results.delete(this.results.keys().next().value!);
  }

  result(historyId: number): QueryResult | null { return this.results.get(historyId) ?? null; }

  close(): void { this.tunnels.closeAll(); }
}
