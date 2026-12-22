// Postgres: reads run inside BEGIN READ ONLY with SET LOCAL statement_timeout; SELECT/WITH go through a cursor so only
// rowCap+1 rows are ever fetched. A confirmed sandbox write runs in a normal transaction and commits.
import pg from 'pg';
import { isSelectLike } from '../guard.ts';
import { cellValue, safeIdent, type ConnParams, type Driver, type RawResult, type RunOpts } from './index.ts';
import { nodeTls } from '../tls.ts';

/**
 * Types without a time zone come back exactly as Postgres prints them. pg turns `timestamp` and `date` into a JS Date
 * in the server's local zone, and toISOString then shifts it and adds "Z": `updated_at at time zone 'Asia/Kolkata'`
 * read 07:35Z instead of 13:05 (#69). timestamptz stays a Date (a real instant, printed in UTC with Z).
 */
const AS_TEXT = new Set([1082 /* date */, 1083 /* time */, 1114 /* timestamp */, 1182 /* date[] */, 1115 /* timestamp[] */]);
export const pgTypes = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') => (AS_TEXT.has(oid) ? (v: string) => v : pg.types.getTypeParser(oid, format as 'text'))) as typeof pg.types.getTypeParser,
};

export async function connect(p: ConnParams): Promise<Driver> {
  const tls = nodeTls(p.env, p.options); // verified unless a non-prod source trusts self-signed
  const client = new pg.Client({
    host: p.host, port: p.port, database: p.db ?? undefined, user: p.user ?? undefined, password: p.password ?? undefined,
    ssl: tls ?? false, connectionTimeoutMillis: Math.min(p.timeoutMs, 15_000),
    application_name: 'workstation', types: pgTypes,
  });
  client.on('error', () => { /* surfaced by the running query */ });
  await client.connect();

  const inReadTx = async <T>(ms: number, fn: () => Promise<T>): Promise<T> => {
    await client.query('BEGIN READ ONLY');
    try {
      await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(ms))}`);
      return await fn();
    } finally {
      await client.query('ROLLBACK').catch(() => {});
    }
  };

  return {
    async ping() {
      const r = await inReadTx(p.timeoutMs, () => client.query('SELECT version() AS v, current_setting(\'transaction_read_only\') AS ro'));
      return String(r.rows[0]?.v ?? '').split(' on ')[0] || null;
    },
    async tables() {
      const r = await inReadTx(p.timeoutMs, () => client.query(
        `SELECT n.nspname AS s, c.relname AS t, c.reltuples::bigint AS est, c.relkind AS k
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
         ORDER BY (n.nspname <> 'public'), n.nspname, c.relname LIMIT 2000`));
      return r.rows.map((x) => ({
        name: x.s === 'public' ? x.t : `${x.s}.${x.t}`,
        rows: x.k === 'v' || Number(x.est) < 0 ? null : Number(x.est),
        note: x.k === 'v' ? 'view' : x.k === 'm' ? 'mat. view' : null,
      }));
    },
    async columns(table) {
      const parts = safeIdent(table);
      const [schema, name] = parts.length === 1 ? ['public', parts[0]] : parts.slice(-2);
      const r = await inReadTx(p.timeoutMs, () => client.query(
        'SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position',
        [schema, name]));
      return r.rows.map((x) => ({ name: x.column_name, type: x.data_type, nullable: x.is_nullable === 'YES' }));
    },
    async run(statement: string, o: RunOpts): Promise<RawResult> {
      const ms = o.timeoutMs;
      if (!o.readOnly) {
        await client.query('BEGIN');
        try {
          await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(ms))}`);
          const r = await client.query({ text: statement, rowMode: 'array' });
          await client.query('COMMIT');
          const rows = (r.rows ?? []) as unknown[][];
          return { columns: (r.fields ?? []).map((f) => f.name), rows: rows.slice(0, o.rowCap).map((row) => row.map(cellValue)), truncated: rows.length > o.rowCap, affected: r.rowCount ?? null };
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        }
      }
      return inReadTx(ms, async () => {
        let r: pg.QueryArrayResult;
        if (isSelectLike(statement, 'postgres')) {
          await client.query(`DECLARE oc_cursor NO SCROLL CURSOR FOR ${statement}`);
          r = await client.query({ text: `FETCH FORWARD ${o.rowCap + 1} FROM oc_cursor`, rowMode: 'array' });
        } else {
          r = await client.query({ text: statement, rowMode: 'array' });
        }
        const rows = (Array.isArray(r) ? (r.at(-1) as pg.QueryArrayResult) : r);
        return {
          columns: (rows.fields ?? []).map((f) => f.name),
          rows: rows.rows.slice(0, o.rowCap).map((row) => row.map(cellValue)),
          truncated: rows.rows.length > o.rowCap,
        };
      });
    },
    async close() { await client.end().catch(() => {}); },
  };
}
