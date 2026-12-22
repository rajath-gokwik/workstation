// Trino over its REST protocol (POST /v1/statement, follow nextUri) with node:https — no client library, and the same
// certificate checks as the other drivers (server/data/tls.ts). Trino has no
// read-only session mode, so the guard is the read-only layer; query_max_execution_time bounds the query and the
// query is cancelled (DELETE nextUri) once rowCap+1 rows arrive or the timeout hits.
import http from 'node:http';
import https from 'node:https';
import { nodeTls } from '../tls.ts';
import { cellValue, safeIdent, type ConnParams, type Driver, type RawResult, type RunOpts } from './index.ts';

export interface TrinoRequest { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; agent?: https.Agent }
export type TrinoTransport = (url: string, init: TrinoRequest) => Promise<{ status: number; json: () => Promise<unknown> }>;

const httpTransport: TrinoTransport = (url, init) => new Promise((resolve, reject) => {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  const req = lib.request(u, { method: init.method, headers: init.headers, agent: u.protocol === 'https:' ? init.agent : undefined, signal: init.signal }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (d: string) => { body += d; if (body.length > 64 * 1024 * 1024) req.destroy(new Error('Trino response too large')); });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, json: async () => JSON.parse(body) }));
    res.on('error', reject);
  });
  req.on('error', reject);
  req.end(init.body);
});
let transport: TrinoTransport = httpTransport;
/** Tests replace the HTTP layer. */
export function setTrinoTransport(t: TrinoTransport | null): void { transport = t ?? httpTransport; }

interface Page { nextUri?: string; columns?: { name: string; type: string }[]; data?: unknown[][]; error?: { message?: string; errorName?: string } }

export async function connect(p: ConnParams): Promise<Driver> {
  const t = nodeTls(p.env, p.options);
  const tls = !!t;
  const agent = t ? new https.Agent({ keepAlive: true, ...t }) : undefined;
  const base = `${tls ? 'https' : 'http'}://${p.host}:${p.port}`;
  if (p.password && !tls) throw new Error('Trino sends the password only over TLS — turn TLS on.');
  const headers = (timeoutSec: number): Record<string, string> => ({
    'X-Trino-User': p.user || 'workstation',
    'X-Trino-Source': 'workstation',
    'X-Trino-Session': `query_max_execution_time=${Math.max(1, timeoutSec)}s`,
    ...(p.options.catalog ? { 'X-Trino-Catalog': p.options.catalog } : {}),
    ...(p.options.schema ? { 'X-Trino-Schema': p.options.schema } : {}),
    ...(p.password ? { Authorization: `Basic ${Buffer.from(`${p.user ?? ''}:${p.password}`).toString('base64')}` } : {}),
  });

  async function exec(sql: string, cap: number, timeoutMs: number): Promise<RawResult> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let next: string | undefined;
    const cancel = () => { if (next) void transport(next, { method: 'DELETE', headers: headers(1), agent }).catch(() => {}); };
    try {
      let res = await transport(`${base}/v1/statement`, { method: 'POST', body: sql, headers: headers(Math.ceil(timeoutMs / 1000)), signal: ac.signal, agent });
      if (res.status >= 300) throw new Error(`Trino HTTP ${res.status}${res.status === 401 ? ' (check user/password)' : ''}`);
      let page = (await res.json()) as Page;
      let columns: string[] = [];
      const rows: unknown[][] = [];
      for (;;) {
        if (page.error) throw new Error(page.error.message ?? page.error.errorName ?? 'Trino query failed');
        if (page.columns && !columns.length) columns = page.columns.map((c) => c.name);
        for (const r of page.data ?? []) rows.push(r.map(cellValue));
        next = page.nextUri;
        if (rows.length > cap) { cancel(); return { columns, rows: rows.slice(0, cap), truncated: true }; }
        if (!next) return { columns, rows, truncated: false };
        res = await transport(next, { method: 'GET', headers: headers(Math.ceil(timeoutMs / 1000)), signal: ac.signal, agent });
        if (res.status === 503) { await new Promise((r) => setTimeout(r, 100)); continue; }
        if (res.status >= 300) throw new Error(`Trino HTTP ${res.status}`);
        page = (await res.json()) as Page;
      }
    } catch (e) {
      cancel();
      if ((e as Error).name === 'AbortError') throw new Error(`Query timed out after ${Math.round(timeoutMs / 1000)} s.`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async ping() {
      const r = await exec('SELECT node_version FROM system.runtime.nodes LIMIT 1', 1, p.timeoutMs);
      return r.rows[0] ? `Trino ${String(r.rows[0][0])}` : null;
    },
    async tables() {
      const schema = p.options.schema;
      const r = schema
        ? await exec(`SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = '${safeIdent(schema)[0]}' ORDER BY 1 LIMIT 2000`, 2000, p.timeoutMs)
        : await exec("SELECT table_schema || '.' || table_name, table_type FROM information_schema.tables WHERE table_schema <> 'information_schema' ORDER BY 1 LIMIT 2000", 2000, p.timeoutMs);
      return r.rows.map((x) => ({ name: String(x[0]), rows: null, note: String(x[1]) === 'VIEW' ? 'view' : null }));
    },
    async columns(table) {
      const r = await exec(`DESCRIBE ${safeIdent(table).map((x) => `"${x}"`).join('.')}`, 2000, p.timeoutMs);
      return r.rows.map((x) => ({ name: String(x[0]), type: String(x[1]) }));
    },
    async run(statement: string, o: RunOpts): Promise<RawResult> {
      return exec(statement, o.rowCap, o.timeoutMs);
    },
    async close() { agent?.destroy(); },
  };
}
