import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setDriverFactory, type ConnParams } from '../../server/data/drivers/index.ts';
import { setKeychainExec } from '../../server/data/keychain.ts';
import { fakeSecurity } from './fakeSecurity.ts';
import { registerData, type DataModule } from '../../server/data/routes.ts';
import type { Ctx } from '../../server/runs.ts';
import { tmpCtx } from '../helpers.ts';

const SECRET = 'Sup3r-Secret-Pa55';

let ctx: Ctx;
let app: FastifyInstance;
let mod: DataModule;
let keychain: Map<string, string>;
let dbFile: string;
let base: string;
const responses: string[] = [];

async function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) {
  const res = await fetch(`${base}${url}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  responses.push(text);
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> & unknown[] };
}

beforeEach(async () => {
  ctx = tmpCtx();
  keychain = fakeSecurity().items;
  dbFile = path.join(ctx.dataDir, 'shop.db');
  const d = new DatabaseSync(dbFile);
  d.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, first_name TEXT, phone TEXT, city TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, total REAL, status TEXT);
    INSERT INTO customers VALUES (1, 'Asha', '9876543210', 'Pune'), (2, 'Ravi', '9123456780', 'Delhi');`);
  for (let i = 1; i <= 620; i++) d.prepare('INSERT INTO orders VALUES (?, ?, ?, ?)').run(i, (i % 2) + 1, i * 10, i % 3 ? 'paid' : 'cod');
  d.close();
  app = Fastify();
  mod = registerData(app, ctx);
  base = await app.listen({ host: '127.0.0.1', port: 0 });
  responses.length = 0;
});

afterEach(async () => {
  setKeychainExec(null);
  setDriverFactory('postgres', null);
  mod.svc.close();
  await app.close();
  ctx.store.close();
});

const sqlite = (env: 'prod' | 'sandbox' | 'local') => ({ name: `Shop ${env}`, type: 'sqlite', env, db: dbFile });

describe('Local SQLite end to end', () => {
  it('adds a source, browses the schema and runs a capped read', async () => {
    const t = await call('POST', '/api/data/test', sqlite('local'));
    expect(t.body).toMatchObject({ ok: true, error: null });
    expect(String(t.body.note)).toMatch(/^SQLite /);

    const s = await call('POST', '/api/data/sources', sqlite('local'));
    expect(s.status).toBe(200);
    const ref = s.body.ref as string;
    expect(s.body.cli).toBe(`sqlite3 ${dbFile}`);

    const list = await call('GET', '/api/data/sources');
    expect((list.body.sources as { ref: string }[]).map((x) => x.ref)).toEqual([ref]); // personal sources only
    expect(list.body).not.toHaveProperty('managed');
    expect((list.body.sources as object[])[0]).not.toHaveProperty('managed');
    expect((await call('POST', '/api/data/managed/refresh')).status).toBe(404);

    const tables = await call('GET', `/api/data/sources/${ref}/tables`);
    expect(tables.body).toEqual([{ name: 'customers', rows: 2, note: null }, { name: 'orders', rows: 620, note: null }]);
    const cols = await call('GET', `/api/data/sources/${ref}/columns?table=customers`);
    expect((cols.body as unknown as { name: string }[]).map((c) => c.name)).toEqual(['id', 'first_name', 'phone', 'city']);

    const q = await call('POST', `/api/data/sources/${ref}/query`, { query: 'SELECT id, total FROM orders ORDER BY id' });
    expect(q.status).toBe(200);
    const r = q.body.result as { columns: string[]; rows: unknown[][]; rowCount: number; truncated: boolean; ms: number };
    expect(r.columns).toEqual(['id', 'total']);
    expect(r.rowCount).toBe(500);
    expect(r.truncated).toBe(true);
    expect(r.rows[0]).toEqual([1, 10]);
    expect((q.body.guard as { summary: string }).summary).toMatch(/query_only · limit 500/);

    const h = await call('GET', `/api/data/sources/${ref}/history`);
    expect(h.body[0]).toMatchObject({ status: 'ok', row_count: 500, truncated: 1, kind: 'read' });
  });

  it('prod-flagged source rejects an UPDATE typed by hand, and multi-statements, and leaves data unchanged', async () => {
    const ref = (await call('POST', '/api/data/sources', sqlite('prod'))).body.ref as string;
    for (const query of ["UPDATE orders SET status = 'x'", 'DELETE FROM orders', 'SELECT 1; DELETE FROM orders', 'DROP TABLE orders', "PRAGMA query_only = OFF"]) {
      const r = await call('POST', `/api/data/sources/${ref}/query`, { query, confirm: 'anything' });
      expect(r.status, query).toBe(403);
    }
    const n = await call('POST', `/api/data/sources/${ref}/query`, { query: "SELECT count(*) AS n FROM orders WHERE status = 'x'" });
    expect((n.body.result as { rows: unknown[][] }).rows).toEqual([[0]]);
    const h = await call('GET', `/api/data/sources/${ref}/history`);
    expect((h.body as unknown as { status: string }[]).filter((x) => x.status === 'refused')).toHaveLength(5);
  });

  it('session-level read-only holds even if a write slipped past the guard', async () => {
    const ref = (await call('POST', '/api/data/sources', sqlite('prod'))).body.ref as string;
    // Bypass the guard on purpose: call the driver with readOnly like the service does for reads.
    const { openDriver } = await import('../../server/data/drivers/index.ts');
    const d = await openDriver({ type: 'sqlite', env: 'prod', host: '', port: 0, db: dbFile, user: null, password: null, options: {}, timeoutMs: 5000 } as ConnParams);
    await expect(d.run("UPDATE orders SET status = 'x'", { readOnly: true, rowCap: 10, timeoutMs: 5000 })).rejects.toThrow(/readonly/i);
    expect(ref).toBeTruthy();
  });

  it('sandbox write runs only with the confirm token for that exact query', async () => {
    const ref = (await call('POST', '/api/data/sources', sqlite('sandbox'))).body.ref as string;
    const query = "UPDATE orders SET status = 'refunded' WHERE id = 1";
    const first = await call('POST', `/api/data/sources/${ref}/query`, { query });
    expect(first.status).toBe(409);
    expect(first.body.needsConfirm).toBe(true);
    const token = first.body.confirmToken as string;
    // A token for a different query does not work.
    const other = await call('POST', `/api/data/sources/${ref}/query`, { query: "UPDATE orders SET status = 'refunded'", confirm: token });
    expect(other.status).toBe(409);
    const ok = await call('POST', `/api/data/sources/${ref}/query`, { query, confirm: token });
    expect(ok.status).toBe(200);
    expect((ok.body.result as { affected: number }).affected).toBe(1);
    const chk = await call('POST', `/api/data/sources/${ref}/query`, { query: 'SELECT status FROM orders WHERE id = 1' });
    expect((chk.body.result as { rows: unknown[][] }).rows).toEqual([['refunded']]);
    // The check endpoint reports the same token.
    const g = await call('POST', `/api/data/sources/${ref}/check`, { query });
    expect(g.body).toMatchObject({ ok: true, kind: 'write', needsConfirm: true, confirmToken: token });
  });

  it("Claude's tool endpoint: reads only (even on sandbox), small cap, PII masked", async () => {
    const ref = (await call('POST', '/api/data/sources', sqlite('sandbox'))).body.ref as string;
    const r = await call('POST', `/api/data/agent/${ref}/query`, { query: 'SELECT first_name, phone, city FROM customers ORDER BY id' });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(/Asha|9876543210/);
    expect(r.body.rows).toEqual([[expect.stringMatching(/^\[masked:/), expect.stringMatching(/^\[masked:/), 'Pune'], [expect.any(String), expect.any(String), 'Delhi']]);
    expect(r.body.maskedColumns).toEqual(['first_name', 'phone']);
    const big = await call('POST', `/api/data/agent/${ref}/query`, { query: 'SELECT id FROM orders' });
    expect(big.body).toMatchObject({ rowCount: 50, truncated: true });
    const w = await call('POST', `/api/data/agent/${ref}/query`, { query: "UPDATE orders SET status = 'x'" });
    expect(w.status).toBe(403);
    expect(w.body.error).toMatch(/Claude may only run read/);
  });

  it('times out a slow query', async () => {
    ctx.config = { ...ctx.config, data: { timeoutSec: 1 } } as typeof ctx.config;
    const ref = (await call('POST', '/api/data/sources', sqlite('local'))).body.ref as string;
    const r = await call('POST', `/api/data/sources/${ref}/query`, {
      query: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c',
    });
    expect(r.status).toBe(502);
    expect(r.body.error).toMatch(/timed out/);
  }, 15_000);

  it('edits and deletes a source (history and conversations go with it)', async () => {
    const ref = (await call('POST', '/api/data/sources', sqlite('local'))).body.ref as string;
    const e = await call('PUT', `/api/data/sources/${ref}`, { ...sqlite('sandbox'), name: 'Renamed' });
    expect(e.body).toMatchObject({ name: 'Renamed', env: 'sandbox' });
    await call('POST', `/api/data/sources/${ref}/conversations`);
    const del = await call('DELETE', `/api/data/sources/${ref}`);
    expect(del.status).toBe(200);
    expect((await call('GET', `/api/data/sources/${ref}`)).status).toBe(404);
    expect(mod.svc.db.conversations(ref)).toHaveLength(0);
  });

  it('activity: queries per source and hour (ok vs failed) and the latest queries, newest first; each run is announced', async () => {
    const ref = (await call('POST', '/api/data/sources', sqlite('prod'))).body.ref as string;
    const { bus } = await import('../../server/events.ts');
    const seen: unknown[] = [];
    const off = (e: unknown) => seen.push(e);
    bus.on('event', off);
    await call('POST', `/api/data/session/${ref}/query`, { query: 'SELECT count(*) FROM orders' });
    await call('POST', `/api/data/sources/${ref}/query`, { query: 'DELETE FROM orders' });
    bus.off('event', off);
    expect(seen.filter((e) => (e as { what?: string }).what === 'query')).toHaveLength(2);
    const a = await call('GET', '/api/data/activity?days=1');
    expect(a.body.hours).toEqual([{ ref, hour: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d$/), ok: 1, err: 1 }]);
    expect((a.body.recent as { query: string; status: string; by_agent: number }[]).map((r) => [r.query, r.status, r.by_agent]))
      .toEqual([['DELETE FROM orders', 'refused', 0], ['SELECT count(*) FROM orders', 'ok', 1]]);
  });

  it('validates input', async () => {
    expect((await call('POST', '/api/data/sources', { name: '', type: 'sqlite', env: 'local', db: dbFile })).status).toBe(400);
    expect((await call('POST', '/api/data/sources', { name: 'x', type: 'oracle', env: 'local' })).status).toBe(400);
    expect((await call('POST', '/api/data/sources', { name: 'x', type: 'postgres', env: 'prod', host: 'h; rm -rf /' })).status).toBe(400);
    expect((await call('POST', '/api/data/sources', { name: 'x', type: 'postgres', env: 'prod', host: 'db', ssh_host: '-oProxyCommand=x' })).status).toBe(400);
    expect((await call('POST', '/api/data/test', { name: 'x', type: 'sqlite', env: 'local', db: '/nope/missing.db' })).body.error).toMatch(/No file/);
  });
});

describe('secrets never leave the Keychain', () => {
  it('password goes to the Keychain only — not the DB, not any API response, not errors', async () => {
    const seen: (string | null)[] = [];
    setDriverFactory('postgres', async (p) => {
      seen.push(p.password);
      return {
        ping: async () => 'PostgreSQL 16',
        tables: async () => [{ name: 'merchant_config', rows: 10 }],
        columns: async () => [{ name: 'id', type: 'text' }],
        // A driver error that echoes the password must be scrubbed.
        run: async () => { throw new Error(`password authentication failed: "${p.password}"`); },
        close: async () => {},
      };
    });
    const form = { name: 'Sandbox core', type: 'postgres', env: 'sandbox', host: 'db.sandbox.internal', port: 5432, db: 'checkout', user: 'ro', password: SECRET };
    const test = await call('POST', '/api/data/test', form);
    expect(test.body.ok).toBe(true);
    const created = await call('POST', '/api/data/sources', form);
    expect(created.status).toBe(200);
    const ref = created.body.ref as string;
    expect(created.body.has_secret).toBe(true);
    expect(created.body).not.toHaveProperty('password');
    await call('GET', '/api/data/sources');
    await call('GET', `/api/data/sources/${ref}`);
    await call('GET', `/api/data/sources/${ref}/tables`);
    const q = await call('POST', `/api/data/sources/${ref}/query`, { query: 'SELECT 1' });
    expect(q.status).toBe(502);
    expect(q.body.error).toContain('••••');
    await call('GET', `/api/data/sources/${ref}/history`);
    await call('PUT', `/api/data/sources/${ref}`, { ...form, password: undefined, name: 'Sandbox core 2' });
    await call('POST', '/api/data/test', { ...form, password: undefined, id: Number(ref) });

    expect(seen.every((s) => s === SECRET)).toBe(true); // the driver got it from the Keychain each time
    expect([...keychain.values()]).toEqual([SECRET]);
    for (const body of responses) expect(body).not.toContain(SECRET);
    // Nothing in the console DB holds it.
    const dump = JSON.stringify([
      ctx.store.db.prepare('SELECT * FROM data_sources').all(),
      ctx.store.db.prepare('SELECT * FROM query_history').all(),
      ctx.store.db.prepare('SELECT * FROM meta').all(),
    ]);
    expect(dump).not.toContain(SECRET);
    expect(fs.readFileSync(path.join(ctx.dataDir, 'test.db')).includes(SECRET)).toBe(false);

    // Delete removes the Keychain item.
    await call('DELETE', `/api/data/sources/${ref}`);
    expect(keychain.size).toBe(0);
  });

  it('a missing Keychain item gives a plain error, not a connection without auth', async () => {
    setDriverFactory('postgres', async () => { throw new Error('should not connect'); });
    const created = await call('POST', '/api/data/sources', { name: 'x', type: 'postgres', env: 'sandbox', host: 'db', password: SECRET });
    keychain.clear();
    const r = await call('GET', `/api/data/sources/${created.body.ref}/tables`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/missing from the Keychain/);
  });
});

describe('console sessions\' data tools (/api/data/session/*)', () => {
  it('the source env decides: prod reads only, sandbox writes run without a confirm; rows unmasked; indexes listed', async () => {
    const prod = (await call('POST', '/api/data/sources', sqlite('prod'))).body.ref as string;
    const sbx = (await call('POST', '/api/data/sources', sqlite('sandbox'))).body.ref as string;
    const read = await call('POST', `/api/data/session/${prod}/query`, { query: 'SELECT first_name, phone FROM customers ORDER BY id' });
    expect(read.status).toBe(200);
    expect(read.body.rows).toEqual([['Asha', '9876543210'], ['Ravi', '9123456780']]); // not masked
    const w = await call('POST', `/api/data/session/${prod}/query`, { query: "UPDATE orders SET status = 'x'" });
    expect(w.status).toBe(403);
    expect(w.body.error).toMatch(/Prod sources are read-only/);
    const ok = await call('POST', `/api/data/session/${sbx}/query`, { query: 'CREATE INDEX orders_by_customer ON orders (customer_id)' });
    expect(ok.status).toBe(200);
    const upd = await call('POST', `/api/data/session/${sbx}/query`, { query: "UPDATE orders SET status = 'refunded' WHERE id = 1" });
    expect(upd.status).toBe(200);
    expect(upd.body.affected).toBe(1);
    expect((await call('POST', `/api/data/session/${sbx}/query`, { query: 'SELECT 1; SELECT 2' })).status).toBe(403); // one statement
    const ix = await call('GET', `/api/data/session/${prod}/indexes?table=orders`);
    expect(ix.body).toMatchObject({ table: 'orders', indexes: [{ name: 'orders_by_customer', definition: expect.stringContaining('customer_id') }] });
    const hist = ctx.store.db.prepare('SELECT kind, status, by_agent FROM query_history ORDER BY id').all();
    expect(hist).toEqual([
      { kind: 'read', status: 'ok', by_agent: 1 }, { kind: 'write', status: 'refused', by_agent: 1 },
      { kind: 'write', status: 'ok', by_agent: 1 }, { kind: 'write', status: 'ok', by_agent: 1 }, { kind: 'write', status: 'refused', by_agent: 1 },
    ]);
    // the UI path still needs the confirm, and the data chat's agent path still refuses writes
    expect((await call('POST', `/api/data/sources/${sbx}/query`, { query: "UPDATE orders SET status = 'y' WHERE id = 2" })).status).toBe(409);
    expect((await call('POST', `/api/data/agent/${sbx}/query`, { query: "UPDATE orders SET status = 'y' WHERE id = 2" })).status).toBe(403);
  });

  it('session queries get a 10 s timeout whatever data.timeoutSec says', async () => {
    const opts: number[] = [];
    setDriverFactory('postgres', async () => ({
      ping: async () => null, tables: async () => [], columns: async () => [], close: async () => {},
      run: async (_s, o) => { opts.push(o.timeoutMs); return { columns: ['n'], rows: [[1]], truncated: false }; },
    }));
    const ref = (await call('POST', '/api/data/sources', { name: 'pg', type: 'postgres', env: 'prod', host: 'db.internal', db: 'core', user: 'ro' })).body.ref as string;
    await call('POST', `/api/data/session/${ref}/query`, { query: 'SELECT 1' });
    await call('POST', `/api/data/sources/${ref}/query`, { query: 'SELECT 1' });
    expect(opts).toEqual([10_000, 30_000]);
    expect((await call('GET', `/api/data/session/${ref}/indexes?table=x; drop`)).status).toBe(400);
  });

  it("a connection that fails says so, fails fast for 30 s, and shows on the source; a slow query says it is the query (#40-#50, #55, #78)", async () => {
    let connects = 0;
    let mode: 'down' | 'slow' | 'ok' = 'down';
    setDriverFactory('postgres', async () => {
      connects++;
      if (mode === 'down') throw new Error('timeout expired');
      return {
        ping: async () => null, tables: async () => [], columns: async () => [], close: async () => {},
        run: async () => { if (mode === 'slow') throw new Error('canceling statement due to statement timeout'); return { columns: ['n'], rows: [[1]], truncated: false }; },
      };
    });
    const ref = (await call('POST', '/api/data/sources', { name: 'core DB (PROD)', type: 'postgres', env: 'prod', host: 'db.internal', db: 'core', user: 'ro' })).body.ref as string;
    const a = await call('POST', `/api/data/session/${ref}/query`, { query: 'SELECT 1' });
    expect(a.status).toBe(503);
    expect(a.body.error).toMatch(/^Can't reach core DB \(PROD\) \(db\.internal:5432\): timeout expired\. This is the connection, not the query/);
    const b = await call('POST', `/api/data/session/${ref}/query`, { query: 'SELECT 1' });
    expect(b.body.error).toMatch(/didn't answer \d+ s ago .* not trying again for \d+ s/);
    expect(connects).toBe(1); // the second call didn't wait out another connect timeout
    const list = (await call('GET', '/api/data/sources')).body.sources as unknown as { health: { ok: boolean; error: string } }[];
    expect(list[0].health).toMatchObject({ ok: false, error: 'timeout expired', last_ok_at: null });
    // 31 s later it tries again; a statement timeout is the query, and the source counts as reachable
    mode = 'slow';
    mod.svc.health.set(Number(ref), { ...mod.svc.health.get(Number(ref))!, at: new Date(Date.now() - 31_000).toISOString() });
    const c = await call('POST', `/api/data/session/${ref}/query`, { query: 'SELECT * FROM orders' });
    expect(c.status).toBe(504);
    expect(c.body.error).toMatch(/ran past 10 s and was cancelled \(the connection is fine\)/);
    expect(mod.svc.health.get(Number(ref))!.ok).toBe(true);
  });
});
