// MySQL: reads run with SET SESSION TRANSACTION READ ONLY + max_execution_time inside START TRANSACTION READ ONLY;
// rows stream and the connection is dropped once rowCap+1 arrive, so a big result is never pulled in full.
import mysql from 'mysql2';
import { cellValue, safeIdent, type ConnParams, type Driver, type RawResult, type RunOpts } from './index.ts';
import { nodeTls } from '../tls.ts';

type Conn = mysql.Connection;

const q = (c: Conn, sql: string, values: unknown[] = []) => new Promise<unknown>((resolve, reject) => {
  c.query({ sql, values }, (err, rows) => (err ? reject(err) : resolve(rows)));
});

/** Streams rows; resolves early (truncated) after cap+1 rows by destroying the connection. */
function stream(c: Conn, sql: string, cap: number): Promise<RawResult & { destroyed: boolean }> {
  return new Promise((resolve, reject) => {
    let columns: string[] = [];
    const rows: unknown[][] = [];
    let settled = false;
    let affected: number | null = null;
    const query = c.query({ sql, rowsAsArray: true });
    query.on('fields', (f: { name: string }[] | undefined) => { if (f) columns = f.map((x) => x.name); });
    query.on('result', (row: unknown) => {
      if (settled) return;
      if (Array.isArray(row)) {
        rows.push(row.map(cellValue));
        if (rows.length > cap) { settled = true; c.destroy(); resolve({ columns, rows: rows.slice(0, cap), truncated: true, destroyed: true }); }
      } else if (row && typeof row === 'object' && 'affectedRows' in row) {
        affected = Number((row as { affectedRows: number }).affectedRows);
      }
    });
    query.on('error', (e: Error) => { if (!settled) { settled = true; reject(e); } });
    query.on('end', () => { if (!settled) { settled = true; resolve({ columns, rows, truncated: false, affected, destroyed: false }); } });
  });
}

export async function connect(p: ConnParams): Promise<Driver> {
  const tls = nodeTls(p.env, p.options);
  const c = mysql.createConnection({
    host: p.host, port: p.port, user: p.user ?? undefined, password: p.password ?? undefined, database: p.db ?? undefined,
    ssl: tls, connectTimeout: Math.min(p.timeoutMs, 15_000), dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
    multipleStatements: false,
  });
  c.on('error', () => { /* surfaced by the running query */ });
  await new Promise<void>((resolve, reject) => c.connect((e) => (e ? reject(e) : resolve())));
  let alive = true;

  const readOnlySession = async (ms: number) => {
    await q(c, 'SET SESSION TRANSACTION READ ONLY');
    await q(c, `SET SESSION max_execution_time = ${Math.max(1, Math.floor(ms))}`);
  };

  return {
    async ping() {
      await readOnlySession(p.timeoutMs);
      const r = (await q(c, 'SELECT VERSION() AS v')) as { v: string }[];
      return r[0]?.v ? `MySQL ${r[0].v}` : null;
    },
    async tables() {
      await readOnlySession(p.timeoutMs);
      const r = (await q(c, "SELECT table_name AS t, table_rows AS n, table_type AS k FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name LIMIT 2000")) as { t: string; n: number | null; k: string }[];
      return r.map((x) => ({ name: x.t, rows: x.n == null ? null : Number(x.n), note: x.k === 'VIEW' ? 'view' : null }));
    },
    async columns(table) {
      const name = safeIdent(table).at(-1)!;
      await readOnlySession(p.timeoutMs);
      const r = (await q(c, 'SELECT column_name AS c, column_type AS t, is_nullable AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position', [name])) as { c: string; t: string; n: string }[];
      return r.map((x) => ({ name: x.c, type: x.t, nullable: x.n === 'YES' }));
    },
    async run(statement: string, o: RunOpts): Promise<RawResult> {
      if (o.readOnly) {
        await readOnlySession(o.timeoutMs);
        await q(c, 'START TRANSACTION READ ONLY');
        const r = await stream(c, statement, o.rowCap);
        if (r.destroyed) alive = false; else await q(c, 'ROLLBACK').catch(() => {});
        return { columns: r.columns, rows: r.rows, truncated: r.truncated };
      }
      await q(c, `SET SESSION max_execution_time = ${Math.max(1, Math.floor(o.timeoutMs))}`);
      const r = await stream(c, statement, o.rowCap);
      if (r.destroyed) alive = false;
      return { columns: r.columns, rows: r.rows, truncated: r.truncated, affected: r.affected ?? null };
    },
    async close() {
      if (!alive) return;
      await new Promise<void>((resolve) => c.end(() => resolve()));
    },
  };
}
