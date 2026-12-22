// Session-level read-only (belt and braces) per driver, with the database client modules mocked.
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const log: { lib: string; what: string; arg?: unknown }[] = [];
const opts: Record<string, unknown> = {};
afterEach(() => { log.length = 0; vi.unstubAllGlobals(); });

vi.mock('pg', () => {
  class Client {
    constructor(o: unknown) { opts.pg = o; }
    on() {}
    async connect() { log.push({ lib: 'pg', what: 'connect' }); }
    async query(q: string | { text: string }) {
      const text = typeof q === 'string' ? q : q.text;
      log.push({ lib: 'pg', what: text });
      if (text.startsWith('FETCH')) return { fields: [{ name: 'n' }], rows: [[1], [2], [3]] };
      return { fields: [], rows: [], rowCount: 4 };
    }
    async end() {}
  }
  return { default: { Client, types: { getTypeParser: (oid: number) => (v: string) => (oid === 1184 ? new Date(v) : `default:${v}`) } } };
});

vi.mock('mysql2', () => {
  const conn = {
    on() {}, connect(cb: (e: null) => void) { cb(null); }, end(cb: () => void) { cb(); }, destroy() { log.push({ lib: 'mysql', what: 'destroy' }); },
    query(q: { sql: string; rowsAsArray?: boolean }, cb?: (e: null, r: unknown) => void) {
      log.push({ lib: 'mysql', what: q.sql });
      if (cb) { cb(null, []); return; }
      const em = new EventEmitter();
      setImmediate(() => {
        em.emit('fields', [{ name: 'n' }]);
        for (let i = 0; i < 5; i++) em.emit('result', [i]);
        em.emit('end');
      });
      return em;
    },
  };
  return { default: { createConnection: (o: unknown) => { opts.mysql = o; return conn; } } };
});

vi.mock('@clickhouse/client', () => ({
  createClient: (o: { http_agent?: { options: unknown } }) => (opts.ch = o.http_agent?.options, {
    query: async (o: unknown) => { log.push({ lib: 'ch', what: 'query', arg: o }); return { json: async () => [['n'], ['UInt8'], [1], [2], [3]] }; },
    command: async (o: unknown) => { log.push({ lib: 'ch', what: 'command', arg: o }); },
    close: async () => {},
  }),
}));

vi.mock('ioredis', () => ({
  Redis: class {
    constructor(o: unknown) { opts.redis = o; }
    on() {}
    async connect() { if (opts.redisConnectError) throw new Error(String(opts.redisConnectError)); }
    disconnect() {}
    async call(cmd: string, ...args: string[]) {
      log.push({ lib: 'redis', what: [cmd, ...args].join(' ') });
      if (cmd === 'SCAN') return args[0] === '0' ? ['17', ['a:1', 'a:2']] : ['0', ['a:3']];
      return 'v';
    }
  },
}));

vi.mock('mongodb', async (orig) => {
  const real = await orig<typeof import('mongodb')>();
  class MongoClient {
    constructor(_uri: string, o: unknown) { opts.mongo = o; }
    async connect() {}
    db() { return {}; }
    async close() {}
  }
  return { ...real, MongoClient };
});

const params = (type: string) => ({ type, env: 'prod', host: 'h', port: 1, db: 'd', user: 'u', password: 'p', options: {}, timeoutMs: 5000 }) as never;

describe('postgres driver', () => {
  it('reads run in BEGIN READ ONLY + SET LOCAL statement_timeout, through a capped cursor, then roll back', async () => {
    const { connect } = await import('../../server/data/drivers/postgres.ts');
    const d = await connect(params('postgres'));
    const r = await d.run('SELECT n FROM t', { readOnly: true, rowCap: 2, timeoutMs: 30_000 });
    expect(log.filter((l) => l.lib === 'pg').map((l) => l.what)).toEqual([
      'connect', 'BEGIN READ ONLY', 'SET LOCAL statement_timeout = 30000', 'DECLARE oc_cursor NO SCROLL CURSOR FOR SELECT n FROM t', 'FETCH FORWARD 3 FROM oc_cursor', 'ROLLBACK',
    ]);
    expect(r).toEqual({ columns: ['n'], rows: [[1], [2]], truncated: true });
  });
  it('SHOW / EXPLAIN run directly, still read-only', async () => {
    const { connect } = await import('../../server/data/drivers/postgres.ts');
    const d = await connect(params('postgres'));
    await d.run('EXPLAIN SELECT 1', { readOnly: true, rowCap: 2, timeoutMs: 1000 });
    expect(log.map((l) => l.what).slice(1)).toEqual(['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 1000', 'EXPLAIN SELECT 1', 'ROLLBACK']);
  });
  it('timestamp / date without a time zone come back as Postgres prints them, not shifted with a Z (#69)', async () => {
    const { connect, pgTypes } = await import('../../server/data/drivers/postgres.ts');
    await connect(params('postgres'));
    expect((opts.pg as { types: unknown }).types).toBe(pgTypes);
    expect(pgTypes.getTypeParser(1114)('2026-12-01 13:05:40')).toBe('2026-12-01 13:05:40');
    expect(pgTypes.getTypeParser(1082)('2026-12-01')).toBe('2026-12-01');
    expect(pgTypes.getTypeParser(1184)('2026-12-01T07:35:40Z')).toBeInstanceOf(Date); // timestamptz: still an instant
  });
  it('a confirmed write commits in its own transaction', async () => {
    const { connect } = await import('../../server/data/drivers/postgres.ts');
    const d = await connect(params('postgres'));
    const r = await d.run('UPDATE t SET a = 1', { readOnly: false, rowCap: 10, timeoutMs: 1000 });
    expect(log.map((l) => l.what).slice(1)).toEqual(['BEGIN', 'SET LOCAL statement_timeout = 1000', 'UPDATE t SET a = 1', 'COMMIT']);
    expect(r.affected).toBe(4);
  });
});

describe('mysql driver', () => {
  it('sets a read-only session with max_execution_time and stops streaming at the cap', async () => {
    const { connect } = await import('../../server/data/drivers/mysql.ts');
    const d = await connect(params('mysql'));
    const r = await d.run('SELECT n FROM t', { readOnly: true, rowCap: 3, timeoutMs: 30_000 });
    expect(log.map((l) => l.what)).toEqual([
      'SET SESSION TRANSACTION READ ONLY', 'SET SESSION max_execution_time = 30000', 'START TRANSACTION READ ONLY', 'SELECT n FROM t', 'destroy',
    ]);
    expect(r).toEqual({ columns: ['n'], rows: [[0], [1], [2]], truncated: true });
  });
});

describe('clickhouse driver', () => {
  it('sends readonly=1 (last) with max_execution_time and a result-row cap', async () => {
    const { connect } = await import('../../server/data/drivers/clickhouse.ts');
    const d = await connect(params('clickhouse'));
    const r = await d.run('SELECT n FROM t', { readOnly: true, rowCap: 2, timeoutMs: 30_000 });
    const s = (log[0].arg as { clickhouse_settings: Record<string, unknown> }).clickhouse_settings;
    expect(s).toEqual({ max_execution_time: 30, max_result_rows: '3', result_overflow_mode: 'break', readonly: '1' });
    expect(Object.keys(s).at(-1)).toBe('readonly');
    expect(r).toEqual({ columns: ['n'], rows: [[1], [2]], truncated: true });
  });
});

describe('redis driver', () => {
  it('Redis defaults to plain (no TLS) even on prod; TLS only when the source says so', async () => {
    const { connect } = await import('../../server/data/drivers/redis.ts');
    await connect(params('redis'));
    expect((opts.redis as { tls?: unknown }).tls).toBeUndefined();
    await connect({ ...(params('redis') as object), options: { tls: true } } as never);
    expect((opts.redis as { tls?: unknown }).tls).toBeTruthy();
    const { defaultTls } = await import('../../server/data/types.ts');
    expect([defaultTls('redis', 'prod'), defaultTls('postgres', 'prod'), defaultTls('postgres', 'local')]).toEqual([false, true, false]);
  });

  it('a TLS connection the server drops says to turn TLS off; other errors pass through', async () => {
    const { connect } = await import('../../server/data/drivers/redis.ts');
    opts.redisConnectError = 'Connection is closed.';
    await expect(connect({ ...(params('redis') as object), options: { tls: true } } as never)).rejects.toThrow(/Set TLS to Off/);
    await expect(connect(params('redis'))).rejects.toThrow(/^Connection is closed\.$/); // plain by default: no TLS hint
    opts.redisConnectError = 'NOAUTH Authentication required.';
    await expect(connect({ ...(params('redis') as object), options: { tls: true } } as never)).rejects.toThrow(/^NOAUTH/);
    delete opts.redisConnectError;
  });

  it('SCAN follows the cursor to the end (never KEYS)', async () => {
    const { connect } = await import('../../server/data/drivers/redis.ts');
    const d = await connect(params('redis'));
    const r = await d.run('SCAN 0 MATCH a:* COUNT 1000', { readOnly: true, rowCap: 10, timeoutMs: 5000 });
    expect(log.map((l) => l.what)).toEqual(['SCAN 0 MATCH a:* COUNT 1000', 'SCAN 17 MATCH a:* COUNT 1000']);
    expect(r).toMatchObject({ columns: ['key'], rows: [['a:1'], ['a:2'], ['a:3']], truncated: false });
  });
});

describe('trino driver', () => {
  it('follows nextUri, cancels once the cap is reached, and sets query_max_execution_time', async () => {
    const reqs: { url: string; method: string; headers: Record<string, string>; agent?: { rejectUnauthorized?: boolean; ca?: unknown } }[] = [];
    const { connect, setTrinoTransport } = await import('../../server/data/drivers/trino.ts');
    setTrinoTransport(async (url, init) => {
      reqs.push({ url, method: init.method, headers: init.headers, agent: init.agent?.options });
      const page = url.endsWith('/v1/statement')
        ? { nextUri: 'https://h:1/q/1', columns: [{ name: 'n', type: 'integer' }], data: [[1], [2]] }
        : { nextUri: 'https://h:1/q/2', data: [[3], [4]] };
      return { status: 200, json: async () => page };
    });
    const d = await connect({ ...(params('trino') as object), options: { catalog: 'hive', schema: 'x' } } as never);
    const r = await d.run('SELECT n FROM t', { readOnly: true, rowCap: 3, timeoutMs: 30_000 });
    expect(r).toEqual({ columns: ['n'], rows: [[1], [2], [3]], truncated: true });
    expect(reqs[0].headers['X-Trino-Session']).toBe('query_max_execution_time=30s');
    expect(reqs[0].headers['X-Trino-Catalog']).toBe('hive');
    expect(reqs.at(-1)!.method).toBe('DELETE');
    expect(reqs[0].agent).toMatchObject({ rejectUnauthorized: true, ca: expect.any(Array) });
    setTrinoTransport(null);
  });
});

describe('certificate verification reaches every client', () => {
  const p = (type: string, env: string, options: object) => ({ type, env, host: 'h', port: 1, db: 'd', user: 'u', password: 'p', options, timeoutMs: 5000 }) as never;
  const verified = { rejectUnauthorized: true, ca: expect.any(Array) };
  it('verifies by default (prod and sandbox)', async () => {
    for (const env of ['prod', 'sandbox']) {
      await (await import('../../server/data/drivers/postgres.ts')).connect(p('postgres', env, {}));
      expect(opts.pg).toMatchObject({ ssl: verified });
      await (await import('../../server/data/drivers/mysql.ts')).connect(p('mysql', env, {}));
      expect(opts.mysql).toMatchObject({ ssl: verified });
      await (await import('../../server/data/drivers/redis.ts')).connect(p('redis', env, { tls: true })); // Redis is plain unless TLS is on
      expect(opts.redis).toMatchObject({ tls: verified });
      await (await import('../../server/data/drivers/clickhouse.ts')).connect(p('clickhouse', env, {}));
      expect(opts.ch).toMatchObject(verified);
      await (await import('../../server/data/drivers/mongo.ts')).connect(p('mongodb', env, {}));
      expect(opts.mongo).toMatchObject({ tls: true, ca: expect.any(Array) });
      expect(opts.mongo).not.toHaveProperty('tlsAllowInvalidCertificates');
    }
  });
  it('skips verification only for a sandbox source that trusts self-signed; prod ignores the flag', async () => {
    await (await import('../../server/data/drivers/postgres.ts')).connect(p('postgres', 'sandbox', { trustSelfSigned: true }));
    expect(opts.pg).toMatchObject({ ssl: { rejectUnauthorized: false } });
    await (await import('../../server/data/drivers/mongo.ts')).connect(p('mongodb', 'sandbox', { trustSelfSigned: true }));
    expect(opts.mongo).toMatchObject({ tls: true, tlsAllowInvalidCertificates: true });
    await (await import('../../server/data/drivers/redis.ts')).connect(p('redis', 'prod', { tls: true, trustSelfSigned: true }));
    expect(opts.redis).toMatchObject({ tls: verified });
    await (await import('../../server/data/drivers/mysql.ts')).connect(p('mysql', 'prod', { trustSelfSigned: true }));
    expect(opts.mysql).toMatchObject({ ssl: verified });
  });
  it('plain connection when TLS is off', async () => {
    await (await import('../../server/data/drivers/postgres.ts')).connect(p('postgres', 'local', {}));
    expect(opts.pg).toMatchObject({ ssl: false });
  });
});
