import { describe, expect, it } from 'vitest';
import { classifySql, guardQuery, parseMongo, scanSql, tokenizeRedis } from '../../server/data/guard.ts';
import type { SourceType } from '../../server/data/types.ts';

const L = { rowCap: 500, timeoutSec: 30 };
const SQL_TYPES: SourceType[] = ['postgres', 'mysql', 'clickhouse', 'trino', 'sqlite'];

describe('SQL guard: prod is always read-only', () => {
  const writes = [
    'UPDATE orders SET status = 1 WHERE id = 2',
    'DELETE FROM orders',
    "INSERT INTO t VALUES (1, 'x')",
    'DROP TABLE orders',
    'ALTER TABLE orders ADD COLUMN x int',
    'CREATE TABLE x (a int)',
    'TRUNCATE orders',
    'GRANT ALL ON orders TO bob',
    '  /* sneaky */ update orders set a = 1',
    '-- hi\nDELETE FROM t',
    'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
    'SELECT * INTO new_t FROM t',
    'SELECT * FROM t FOR UPDATE',
    'EXPLAIN ANALYZE DELETE FROM t',
    'SELECT pg_terminate_backend(123)',
    "SELECT set_config('x', 'y', false)",
    'REPLACE INTO t VALUES (1)',
    'MERGE INTO t USING s ON (t.id = s.id) WHEN MATCHED THEN DELETE',
    'COPY t TO STDOUT',
    'CALL do_it()',
    'PRAGMA query_only = OFF',
    'VACUUM',
    'SET statement_timeout = 0',
  ];
  for (const type of SQL_TYPES) {
    for (const q of writes) {
      it(`${type} rejects: ${q.replace(/\n/g, ' ').slice(0, 48)}`, () => {
        const g = guardQuery(type, 'prod', q, L);
        expect(g.ok).toBe(false);
        expect(g.error).toMatch(/read-only|statement/i);
      });
    }
  }

  it('rejects multiple statements on every env, even when each is a read', () => {
    for (const type of SQL_TYPES) for (const env of ['prod', 'sandbox', 'local'] as const) {
      const g = guardQuery(type, env, 'SELECT 1; SELECT 2', L);
      expect(g.ok).toBe(false);
      expect(g.error).toMatch(/One statement at a time/);
      expect(guardQuery(type, env, 'SELECT 1; DROP TABLE t', L).ok).toBe(false);
    }
  });

  it('allows reads, with a trailing semicolon and comments', () => {
    for (const type of SQL_TYPES) {
      for (const q of ['SELECT 1', 'select * from t where a = 1;', 'WITH x AS (SELECT 1) SELECT * FROM x', 'SHOW TABLES', 'EXPLAIN SELECT 1', 'DESCRIBE t', '-- note\nSELECT 2 /* c */']) {
        const g = guardQuery(type, 'prod', q, L);
        expect(g, `${type}: ${q}`).toMatchObject({ ok: true, kind: 'read', needsConfirm: false });
      }
    }
    expect(guardQuery('postgres', 'prod', 'SELECT 1;', L).statement).toBe('SELECT 1');
  });

  it("is not fooled by keywords inside strings, quoted identifiers or comments", () => {
    expect(guardQuery('postgres', 'prod', "SELECT 'DELETE FROM t; DROP TABLE x' AS s", L).ok).toBe(true);
    expect(guardQuery('postgres', 'prod', 'SELECT "update" FROM t -- DELETE', L).ok).toBe(true);
    expect(guardQuery('postgres', 'prod', 'SELECT $$ ; DROP TABLE t $$', L).ok).toBe(true);
    expect(guardQuery('mysql', 'prod', "SELECT 'it\\'s; DROP TABLE t'", L).ok).toBe(true);
    expect(guardQuery('mysql', 'prod', 'SELECT `delete` FROM t # DROP', L).ok).toBe(true);
    // ...but a statement hidden after a closed string is still seen.
    expect(guardQuery('postgres', 'prod', "SELECT 'a'; DELETE FROM t", L).ok).toBe(false);
    expect(guardQuery('postgres', 'prod', 'SELECT updated_at, created_by FROM t', L).ok).toBe(true);
  });

  it('refuses unterminated quotes and comments', () => {
    expect(guardQuery('postgres', 'prod', "SELECT 'abc", L).error).toMatch(/Unterminated/);
    expect(guardQuery('postgres', 'prod', 'SELECT 1 /* x', L).error).toMatch(/Unterminated/);
  });

  it('sandbox and local: a write needs a confirm, never runs silently', () => {
    for (const env of ['sandbox', 'local'] as const) {
      const g = guardQuery('postgres', env, 'UPDATE t SET a = 1', L);
      expect(g).toMatchObject({ ok: true, kind: 'write', needsConfirm: true });
      expect(g.summary).toMatch(/confirm/);
    }
  });

  it('summaries describe the session-level guard', () => {
    expect(guardQuery('postgres', 'prod', 'SELECT 1', L).summary).toBe('read-only transaction · limit 500 · 30 s timeout');
    expect(guardQuery('mysql', 'prod', 'SELECT 1', L).summary).toMatch(/^read-only session/);
    expect(guardQuery('clickhouse', 'prod', 'SELECT 1', L).summary).toMatch(/^readonly=1/);
    expect(guardQuery('sqlite', 'prod', 'SELECT 1', L).summary).toMatch(/^query_only/);
  });

  it('scanSql strips comments but keeps literals in the executed text', () => {
    const { statements } = scanSql("SELECT 'a--b' -- c\n, 2 /* d */", 'postgres');
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toContain("'a--b'");
    expect(statements[0].text).not.toContain('-- c');
    expect(classifySql('', 'postgres').error).toMatch(/empty/);
  });
});

describe('Redis guard', () => {
  it('prod blocks KEYS and points at SCAN', () => {
    const g = guardQuery('redis', 'prod', 'KEYS *', L);
    expect(g.ok).toBe(false);
    expect(g.error).toMatch(/SCAN/);
  });
  it('prod blocks write and admin commands', () => {
    for (const q of ['SET a 1', 'DEL a', 'FLUSHALL', 'FLUSHDB', 'CONFIG SET x y', 'EVAL "return 1" 0', 'EXPIRE a 10', 'HSET h f v', 'GET a\nDEL a', 'SHUTDOWN', 'MEMORY PURGE']) {
      expect(guardQuery('redis', 'prod', q, L).ok, q).toBe(false);
    }
  });
  it('prod allows read commands, several lines', () => {
    for (const q of ['GET a', 'SCAN 0 MATCH fe_cart:* COUNT 1000', 'HGETALL h', 'TTL a\nTYPE a', 'MEMORY USAGE a', 'ZRANGE z 0 -1 WITHSCORES', 'get "key with space"']) {
      expect(guardQuery('redis', 'prod', q, L), q).toMatchObject({ ok: true, kind: 'read' });
    }
    expect(guardQuery('redis', 'prod', 'GET a', L).summary).toMatch(/SCAN, no KEYS/);
  });
  it('sandbox: non-read commands need a confirm', () => {
    expect(guardQuery('redis', 'sandbox', 'DEL a', L)).toMatchObject({ ok: true, kind: 'write', needsConfirm: true });
    expect(guardQuery('redis', 'sandbox', 'KEYS x*', L)).toMatchObject({ ok: true, needsConfirm: true });
  });
  it('tokenizes quotes', () => {
    expect(tokenizeRedis('GET "a b" \'c d\' e')).toEqual(['GET', 'a b', 'c d', 'e']);
    expect(tokenizeRedis('GET "a')).toBeNull();
  });
});

describe('MongoDB guard', () => {
  const q = (o: object) => JSON.stringify(o);
  it('prod allows find, aggregate and countDocuments', () => {
    expect(guardQuery('mongodb', 'prod', q({ collection: 'orders', filter: { a: 1 } }), L)).toMatchObject({ ok: true, kind: 'read' });
    expect(guardQuery('mongodb', 'prod', q({ collection: 'orders', op: 'aggregate', pipeline: [{ $match: {} }, { $group: { _id: '$s', n: { $sum: 1 } } }] }), L).ok).toBe(true);
    expect(guardQuery('mongodb', 'prod', q({ collection: 'orders', op: 'countDocuments', filter: {} }), L).ok).toBe(true);
  });
  it('prod rejects $out, $merge (even nested), server-side JS and writes', () => {
    expect(guardQuery('mongodb', 'prod', q({ collection: 'o', op: 'aggregate', pipeline: [{ $match: {} }, { $out: 'x' }] }), L).error).toMatch(/\$out/);
    expect(guardQuery('mongodb', 'prod', q({ collection: 'o', op: 'aggregate', pipeline: [{ $facet: { a: [{ $merge: { into: 'x' } }] } }] }), L).error).toMatch(/\$merge/);
    expect(guardQuery('mongodb', 'prod', q({ collection: 'o', filter: { $where: 'sleep(1)' } }), L).ok).toBe(false);
    for (const op of ['insertOne', 'updateMany', 'deleteMany', 'replaceOne']) expect(guardQuery('mongodb', 'prod', q({ collection: 'o', op }), L).ok, op).toBe(false);
  });
  it('rejects bad shapes and system collections', () => {
    expect(guardQuery('mongodb', 'prod', 'db.o.find({})', L).error).toMatch(/JSON/);
    expect(parseMongo(q({ collection: 'system.users' })).error).toBeTruthy();
    expect(parseMongo(q({ collection: 'o', op: 'drop' })).error).toMatch(/Unknown op/);
    expect(parseMongo(q({ collection: 'o', op: 'aggregate' })).error).toMatch(/pipeline/);
  });
  it('sandbox: writes need a confirm', () => {
    expect(guardQuery('mongodb', 'sandbox', q({ collection: 'o', op: 'deleteMany', filter: {} }), L)).toMatchObject({ ok: true, needsConfirm: true });
  });
});
