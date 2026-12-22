// ClickHouse over HTTP(S). Reads carry readonly=1 + max_execution_time + max_result_rows (break on overflow), so the
// server stops at rowCap+1 rows. Settings are sent in that order with readonly last: ClickHouse refuses to change
// settings after readonly=1 is applied.
import https from 'node:https';
import { createClient } from '@clickhouse/client';
import { cellValue, safeIdent, type ConnParams, type Driver, type RawResult, type RunOpts } from './index.ts';
import { nodeTls } from '../tls.ts';

export async function connect(p: ConnParams): Promise<Driver> {
  const t = nodeTls(p.env, p.options);
  const tls = !!t;
  const client = createClient({
    url: `${tls ? 'https' : 'http'}://${p.host}:${p.port}`, username: p.user ?? 'default', password: p.password ?? '',
    database: p.db ?? 'default',
    // Our own HTTPS agent so verification uses the console's CA list (or is off for a trusted self-signed sandbox).
    ...(t ? { http_agent: new https.Agent({ keepAlive: true, ...t }), set_basic_auth_header: true } : {}),
    request_timeout: p.timeoutMs + 5000, application: 'workstation',
  });
  const read = async (query: string, o: { rowCap: number; timeoutMs: number }, params?: Record<string, unknown>) => {
    const rs = await client.query({
      query, format: 'JSONCompactEachRowWithNamesAndTypes', query_params: params,
      clickhouse_settings: {
        max_execution_time: Math.max(1, Math.ceil(o.timeoutMs / 1000)),
        max_result_rows: String(o.rowCap + 1),
        result_overflow_mode: 'break',
        readonly: '1',
      },
    });
    const all = (await rs.json()) as unknown[][];
    const [names = [], , ...rows] = all;
    return { columns: names as string[], rows };
  };
  return {
    async ping() {
      const r = await read('SELECT version()', { rowCap: 1, timeoutMs: p.timeoutMs });
      return r.rows[0] ? `ClickHouse ${String(r.rows[0][0])}` : null;
    },
    async tables() {
      const r = await read('SELECT name, total_rows, engine FROM system.tables WHERE database = currentDatabase() ORDER BY name LIMIT 2000', { rowCap: 2000, timeoutMs: p.timeoutMs });
      return r.rows.map((x) => ({ name: String(x[0]), rows: x[1] == null ? null : Number(x[1]), note: /View/.test(String(x[2])) ? 'view' : null }));
    },
    async columns(table) {
      const parts = safeIdent(table);
      const r = parts.length > 1
        ? await read('SELECT name, type FROM system.columns WHERE database = {d:String} AND table = {t:String} ORDER BY position', { rowCap: 2000, timeoutMs: p.timeoutMs }, { d: parts.at(-2), t: parts.at(-1) })
        : await read('SELECT name, type FROM system.columns WHERE database = currentDatabase() AND table = {t:String} ORDER BY position', { rowCap: 2000, timeoutMs: p.timeoutMs }, { t: parts[0] });
      return r.rows.map((x) => ({ name: String(x[0]), type: String(x[1]), nullable: /^Nullable/.test(String(x[1])) }));
    },
    async run(statement: string, o: RunOpts): Promise<RawResult> {
      if (!o.readOnly) {
        await client.command({ query: statement, clickhouse_settings: { max_execution_time: Math.max(1, Math.ceil(o.timeoutMs / 1000)) } });
        return { columns: ['result'], rows: [['ok']], truncated: false, affected: null };
      }
      const r = await read(statement, o);
      return { columns: r.columns, rows: r.rows.slice(0, o.rowCap).map((row) => row.map(cellValue)), truncated: r.rows.length > o.rowCap };
    },
    async close() { await client.close().catch(() => {}); },
  };
}
