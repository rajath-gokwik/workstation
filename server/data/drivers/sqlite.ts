// Local SQLite file (node:sqlite). Each call runs in a short-lived worker thread so a slow query can be killed on
// timeout. Reads open the file with PRAGMA query_only=ON (this Node has no read-only open flag); the guard refuses
// PRAGMA, so a query can't switch it off. SELECT/WITH are capped by a LIMIT wrapper.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isSelectLike } from '../guard.ts';
import { cellValue, safeIdent, type ConnParams, type Driver, type RawResult, type RunOpts } from './index.ts';

const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { file, sql, readOnly, wrapped, cap } = workerData;
let db;
try {
  db = new DatabaseSync(file);
  if (readOnly) db.exec('PRAGMA query_only = ON');
  db.exec('PRAGMA busy_timeout = 2000');
  let rows;
  if (wrapped) {
    try { rows = db.prepare('SELECT * FROM (' + sql + '\\n) LIMIT ' + (cap + 1)).all(); }
    catch { rows = db.prepare(sql).all(); }
    parentPort.postMessage({ ok: true, rows });
  } else if (readOnly) {
    parentPort.postMessage({ ok: true, rows: db.prepare(sql).all() });
  } else {
    const st = db.prepare(sql);
    let rows = [];
    let changes = null;
    try { rows = st.all(); } catch (e) { if (!/does not return data|not return/i.test(String(e.message))) throw e; }
    try { changes = db.prepare('SELECT changes() AS n').get().n; } catch {}
    parentPort.postMessage({ ok: true, rows, changes });
  }
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e && e.message || e) });
} finally { try { db && db.close(); } catch {} }
`;

interface Out { ok: boolean; rows?: Record<string, unknown>[]; changes?: number | null; error?: string }

function inWorker(data: { file: string; sql: string; readOnly: boolean; wrapped: boolean; cap: number }, timeoutMs: number): Promise<Out> {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { eval: true, workerData: data });
    const t = setTimeout(() => { void w.terminate(); reject(new Error(`Query timed out after ${Math.round(timeoutMs / 1000)} s.`)); }, timeoutMs);
    w.once('message', (m: Out) => { clearTimeout(t); void w.terminate(); resolve(m); });
    w.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

export function resolveSqlitePath(p: string | null): string {
  if (!p || !p.trim()) throw new Error('Give the path of the SQLite file.');
  const abs = path.resolve(p.trim().replace(/^~(?=\/|$)/, os.homedir()));
  if (!fs.existsSync(abs)) throw new Error(`No file at ${abs}.`);
  if (!fs.statSync(abs).isFile()) throw new Error(`${abs} is not a file.`);
  return abs;
}

export async function connect(p: ConnParams): Promise<Driver> {
  const file = resolveSqlitePath(p.db);
  const call = async (sql: string, readOnly: boolean, cap: number, timeoutMs: number, wrapped = false): Promise<Out> => {
    const r = await inWorker({ file, sql, readOnly, wrapped, cap }, timeoutMs);
    if (!r.ok) throw new Error(r.error ?? 'SQLite query failed');
    return r;
  };
  const toRaw = (rows: Record<string, unknown>[], cap: number): RawResult => {
    const columns = rows.length ? Object.keys(rows[0]) : [];
    return { columns, rows: rows.slice(0, cap).map((r) => columns.map((c) => cellValue(r[c]))), truncated: rows.length > cap };
  };
  return {
    async ping() {
      const r = await call('SELECT sqlite_version() AS v', true, 1, p.timeoutMs);
      return `SQLite ${String(r.rows?.[0]?.v ?? '')} · ${path.basename(file)}`;
    },
    async tables() {
      const r = await call("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name", true, 5000, p.timeoutMs);
      const list = r.rows ?? [];
      const out = [];
      for (const [i, t] of list.entries()) {
        let rows: number | null = null;
        if (t.type === 'table' && i < 100) {
          try { rows = Number((await call(`SELECT count(*) AS n FROM "${String(t.name).replace(/"/g, '""')}"`, true, 1, 5000)).rows?.[0]?.n ?? null); } catch { /* skip */ }
        }
        out.push({ name: String(t.name), rows, note: t.type === 'view' ? 'view' : null });
      }
      return out;
    },
    async columns(table) {
      const name = safeIdent(table).at(-1)!;
      const r = await call(`SELECT name, type, "notnull" AS nn FROM pragma_table_info('${name.replace(/'/g, "''")}')`, true, 2000, p.timeoutMs);
      return (r.rows ?? []).map((c) => ({ name: String(c.name), type: String(c.type || 'any'), nullable: !Number(c.nn) }));
    },
    async run(statement: string, o: RunOpts): Promise<RawResult> {
      const wrapped = o.readOnly && isSelectLike(statement, 'sqlite');
      const r = await call(statement, o.readOnly, o.rowCap, o.timeoutMs, wrapped);
      const raw = toRaw(r.rows ?? [], o.rowCap);
      return o.readOnly ? raw : { ...raw, affected: r.changes ?? null };
    },
    async close() { /* per-call workers */ },
  };
}
