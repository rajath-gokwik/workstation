// Query guards (DESIGN.md, Data sources). Prod is always read-only; anything not provably a read needs a per-query confirm on
// sandbox/local, and is refused on prod. This is the first layer: every driver also enforces read-only at the session
// level for reads (pg read-only transaction, mysql read-only session, clickhouse readonly=1, sqlite query_only) —
// belt and braces. Multiple statements are refused everywhere.
import type { Env, SourceType } from './types.ts';

export type Dialect = 'postgres' | 'mysql' | 'clickhouse' | 'trino' | 'sqlite';

export interface GuardLimits { rowCap: number; timeoutSec: number }

export interface GuardResult {
  ok: boolean;
  /** 'read' = provably read-only; 'write' = anything else (needs confirm, never on prod). */
  kind: 'read' | 'write';
  /** The single statement to execute (comments removed, no trailing semicolon). */
  statement: string;
  error: string | null;
  /** One line for the UI, e.g. "read-only transaction · limit 500 · 30 s timeout". */
  summary: string;
  /** Shown above the query: "SQL · Postgres", "Redis", "MongoDB". */
  lang: string;
  needsConfirm: boolean;
}

// ---------------------------------------------------------------- SQL

export interface SqlStatement { text: string; code: string }

/**
 * Splits SQL into statements, removing comments. `text` keeps string literals (it is what runs); `code` has every
 * literal and quoted identifier blanked so keyword checks can't be fooled by `'DELETE'` inside a string.
 */
export function scanSql(sql: string, dialect: Dialect): { statements: SqlStatement[]; error: string | null } {
  const statements: SqlStatement[] = [];
  let text = '';
  let code = '';
  let i = 0;
  const n = sql.length;
  const push = () => {
    if (code.trim()) statements.push({ text: text.trim(), code: code.trim() });
    text = '';
    code = '';
  };
  const backslashEscapes = dialect === 'mysql' || dialect === 'clickhouse';
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    // -- line comment (and # for MySQL)
    if ((c === '-' && next === '-') || (c === '#' && dialect === 'mysql')) {
      while (i < n && sql[i] !== '\n') i++;
      text += ' '; code += ' ';
      continue;
    }
    // /* block comment */ (nested in Postgres)
    if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (dialect === 'postgres' && sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue; }
        if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; continue; }
        i++;
      }
      if (depth > 0) return { statements: [], error: 'Unterminated /* comment.' };
      text += ' '; code += ' ';
      continue;
    }
    // Postgres dollar quoting: $$...$$ or $tag$...$tag$
    if (c === '$' && dialect === 'postgres') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) return { statements: [], error: 'Unterminated dollar-quoted string.' };
        text += sql.slice(i, end + tag.length);
        code += "''";
        i = end + tag.length;
        continue;
      }
    }
    // quoted strings and identifiers
    if (c === "'" || c === '"' || (c === '`' && (dialect === 'mysql' || dialect === 'clickhouse'))) {
      const q = c;
      const eString = dialect === 'postgres' && q === "'" && /[eE]$/.test(text) && !/[A-Za-z0-9_][eE]$/.test(text);
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if ((backslashEscapes || eString) && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === q) {
          if (sql[j + 1] === q) { j += 2; continue; } // doubled quote
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return { statements: [], error: 'Unterminated quote.' };
      text += sql.slice(i, j + 1);
      code += q === "'" ? "''" : '"_"';
      i = j + 1;
      continue;
    }
    if (c === ';') { push(); i++; continue; }
    text += c;
    code += c;
    i++;
  }
  push();
  return { statements, error: null };
}

/** First keywords that are reads. DESC is MySQL/ClickHouse shorthand for DESCRIBE. */
export const SQL_READ_FIRST = new Set(['SELECT', 'WITH', 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC']);

/** Anywhere in a SELECT/WITH/EXPLAIN (outside literals): makes it a write (data-modifying CTE, SELECT INTO, FOR UPDATE, EXPLAIN ANALYZE DELETE…). */
const WRITE_WORDS = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|CALL|INTO|ATTACH|DETACH|RENAME|OPTIMIZE|KILL|VACUUM|REINDEX|CLUSTER|LOCK|PRAGMA)\b/i;
/** Functions with side effects that a read-only transaction does not stop. */
const WRITE_FUNCS = /\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|set_config|dblink_exec|dblink|lo_import|lo_export|lo_unlink|pg_advisory_lock|pg_advisory_xact_lock|pg_file_write|pg_promote)\s*\(/i;

export function classifySql(sql: string, dialect: Dialect): { kind: 'read' | 'write'; statement: string; error: string | null; reason: string | null } {
  const { statements, error } = scanSql(sql, dialect);
  if (error) return { kind: 'write', statement: '', error, reason: null };
  if (statements.length === 0) return { kind: 'write', statement: '', error: 'The query is empty.', reason: null };
  if (statements.length > 1) return { kind: 'write', statement: '', error: `One statement at a time — this has ${statements.length}.`, reason: null };
  const s = statements[0];
  const first = (/^[\s(]*([A-Za-z]+)/.exec(s.code)?.[1] ?? '').toUpperCase();
  if (!SQL_READ_FIRST.has(first)) return { kind: 'write', statement: s.text, error: null, reason: first ? `${first} is not a read` : 'not a read statement' };
  if (first === 'SHOW' || first === 'DESCRIBE' || first === 'DESC') return { kind: 'read', statement: s.text, error: null, reason: null };
  const w = WRITE_WORDS.exec(s.code);
  if (w) return { kind: 'write', statement: s.text, error: null, reason: `contains ${w[1].toUpperCase()}` };
  const f = WRITE_FUNCS.exec(s.code);
  if (f) return { kind: 'write', statement: s.text, error: null, reason: `calls ${f[1]}()` };
  return { kind: 'read', statement: s.text, error: null, reason: null };
}

/** The statement starts with SELECT/WITH (so it can be capped with a cursor / LIMIT wrapper). */
export function isSelectLike(statement: string, dialect: Dialect): boolean {
  const s = scanSql(statement, dialect).statements[0];
  return !!s && /^[\s(]*(SELECT|WITH|VALUES)\b/i.test(s.code);
}

// ---------------------------------------------------------------- Redis

/** Read commands allowed on prod. KEYS is deliberately absent: use SCAN. */
export const REDIS_READ = new Set([
  'GET', 'MGET', 'GETRANGE', 'STRLEN', 'EXISTS', 'TTL', 'PTTL', 'EXPIRETIME', 'PEXPIRETIME', 'TYPE', 'DBSIZE', 'PING', 'INFO', 'TIME',
  'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS', 'HSTRLEN', 'HSCAN', 'HRANDFIELD',
  'LRANGE', 'LLEN', 'LINDEX', 'LPOS',
  'SMEMBERS', 'SISMEMBER', 'SMISMEMBER', 'SCARD', 'SSCAN', 'SRANDMEMBER',
  'ZRANGE', 'ZRANGEBYSCORE', 'ZREVRANGE', 'ZREVRANGEBYSCORE', 'ZRANGEBYLEX', 'ZSCORE', 'ZMSCORE', 'ZCARD', 'ZCOUNT', 'ZLEXCOUNT', 'ZRANK', 'ZREVRANK', 'ZSCAN',
  'XLEN', 'XRANGE', 'XREVRANGE', 'XPENDING',
  'GETBIT', 'BITCOUNT', 'BITPOS', 'PFCOUNT', 'GEOPOS', 'GEODIST', 'GEOHASH', 'GEOSEARCH',
  'SCAN',
]);
const REDIS_READ_SUB: Record<string, Set<string>> = {
  MEMORY: new Set(['USAGE']), OBJECT: new Set(['ENCODING', 'IDLETIME', 'FREQ', 'REFCOUNT']), XINFO: new Set(['STREAM', 'GROUPS', 'CONSUMERS']),
};

/** Splits a command line into words; supports "double" and 'single' quotes with backslash escapes in double quotes. */
export function tokenizeRedis(line: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    let word = '';
    if (line[i] === '"' || line[i] === "'") {
      const q = line[i++];
      let closed = false;
      while (i < line.length) {
        if (q === '"' && line[i] === '\\' && i + 1 < line.length) { word += line[i + 1]; i += 2; continue; }
        if (line[i] === q) { closed = true; i++; break; }
        word += line[i++];
      }
      if (!closed) return null;
    } else {
      while (i < line.length && !/\s/.test(line[i])) word += line[i++];
    }
    out.push(word);
  }
  return out;
}

export function parseRedis(query: string): { commands: string[][]; error: string | null } {
  const commands: string[][] = [];
  for (const raw of query.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const t = tokenizeRedis(line);
    if (!t) return { commands: [], error: `Unterminated quote in: ${line.slice(0, 60)}` };
    if (t.length) commands.push(t);
  }
  if (!commands.length) return { commands, error: 'The query is empty.' };
  if (commands.length > 20) return { commands: [], error: 'At most 20 commands per run.' };
  return { commands, error: null };
}

export function redisCommandIsRead(words: string[]): boolean {
  const cmd = words[0].toUpperCase();
  if (REDIS_READ.has(cmd)) return true;
  const sub = REDIS_READ_SUB[cmd];
  return !!sub && words.length > 1 && sub.has(words[1].toUpperCase());
}

// ---------------------------------------------------------------- MongoDB

export const MONGO_READ_OPS = ['find', 'aggregate', 'countDocuments'] as const;
export const MONGO_WRITE_OPS = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany'] as const;

export interface MongoQuery {
  collection: string;
  op: string;
  filter?: Record<string, unknown>;
  projection?: Record<string, unknown>;
  sort?: Record<string, unknown>;
  limit?: number;
  pipeline?: Record<string, unknown>[];
  document?: Record<string, unknown>;
  documents?: Record<string, unknown>[];
  update?: unknown;
  replacement?: Record<string, unknown>;
}

const MONGO_EXAMPLE = '{"collection": "orders", "op": "find", "filter": {"status": "paid"}, "limit": 20}';

/** Finds a key anywhere in a nested object / array. */
function findKey(v: unknown, keys: Set<string>, depth = 0): string | null {
  if (depth > 64 || v === null || typeof v !== 'object') return null;
  if (Array.isArray(v)) { for (const x of v) { const k = findKey(x, keys, depth + 1); if (k) return k; } return null; }
  for (const [k, x] of Object.entries(v)) {
    if (keys.has(k)) return k;
    const f = findKey(x, keys, depth + 1);
    if (f) return f;
  }
  return null;
}

export function parseMongo(query: string): { q: MongoQuery | null; error: string | null } {
  let v: unknown;
  try { v = JSON.parse(query); } catch { return { q: null, error: `MongoDB queries are JSON, e.g. ${MONGO_EXAMPLE}` }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { q: null, error: `MongoDB queries are one JSON object, e.g. ${MONGO_EXAMPLE}` };
  const o = v as Record<string, unknown>;
  if (typeof o.collection !== 'string' || !/^[A-Za-z0-9_.-]{1,120}$/.test(o.collection) || o.collection.startsWith('system.')) {
    return { q: null, error: 'Give a valid "collection" (not a system collection).' };
  }
  const op = typeof o.op === 'string' ? o.op : 'find';
  if (![...MONGO_READ_OPS, ...MONGO_WRITE_OPS].includes(op as never)) return { q: null, error: `Unknown op "${op}". Reads: find, aggregate, countDocuments.` };
  if (op === 'aggregate' && !Array.isArray(o.pipeline)) return { q: null, error: 'aggregate needs a "pipeline" array.' };
  for (const k of ['filter', 'projection', 'sort'] as const) {
    if (o[k] !== undefined && (typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k]))) return { q: null, error: `"${k}" must be an object.` };
  }
  if (o.limit !== undefined && (typeof o.limit !== 'number' || !Number.isInteger(o.limit) || o.limit < 0)) return { q: null, error: '"limit" must be a whole number.' };
  return { q: { ...(o as unknown as MongoQuery), op }, error: null };
}

const MONGO_STAGE_WRITES = new Set(['$out', '$merge']);
const MONGO_JS = new Set(['$where', '$function', '$accumulator']);

export function classifyMongo(q: MongoQuery): { kind: 'read' | 'write'; reason: string | null } {
  if (!(MONGO_READ_OPS as readonly string[]).includes(q.op)) return { kind: 'write', reason: `${q.op} is not a read` };
  const w = findKey(q.pipeline ?? [], MONGO_STAGE_WRITES);
  if (w) return { kind: 'write', reason: `the pipeline uses ${w}` };
  const js = findKey([q.filter ?? {}, q.pipeline ?? []], MONGO_JS);
  if (js) return { kind: 'write', reason: `${js} runs server-side JavaScript` };
  return { kind: 'read', reason: null };
}

// ---------------------------------------------------------------- per source

export function dialectOf(type: SourceType): Dialect | null {
  switch (type) {
    case 'postgres': case 'mysql': case 'clickhouse': case 'trino': case 'sqlite': return type;
    default: return null;
  }
}

export function langOf(type: SourceType): string {
  const d = dialectOf(type);
  if (d) return `SQL · ${({ postgres: 'Postgres', mysql: 'MySQL', clickhouse: 'ClickHouse', trino: 'Trino', sqlite: 'SQLite' } as const)[d]}`;
  return type === 'redis' ? 'Redis' : 'MongoDB';
}

/** The fence language Claude uses for a proposed query. */
export function fenceOf(type: SourceType): string {
  return type === 'redis' ? 'redis' : type === 'mongodb' ? 'json' : 'sql';
}

function readSummary(type: SourceType, l: GuardLimits): string {
  const lim = `limit ${l.rowCap} · ${l.timeoutSec} s timeout`;
  switch (type) {
    case 'postgres': return `read-only transaction · ${lim}`;
    case 'mysql': return `read-only session · ${lim}`;
    case 'clickhouse': return `readonly=1 · ${lim}`;
    case 'sqlite': return `query_only · ${lim}`;
    case 'trino': return `read-only (checked) · ${lim}`;
    case 'mongodb': return `find / aggregate / count only · ${lim}`;
    case 'redis': return `read commands only · SCAN, no KEYS · limit ${l.rowCap}`;
  }
}

/** The guard for one query on one source. Prod refuses everything that is not a read. */
export function guardQuery(type: SourceType, env: Env, query: string, limits: GuardLimits): GuardResult {
  const lang = langOf(type);
  const base = { lang, statement: '', needsConfirm: false };
  const refuse = (error: string): GuardResult => ({ ...base, ok: false, kind: 'write', error, summary: 'refused' });
  if (!query.trim()) return refuse('The query is empty.');
  if (query.length > 100_000) return refuse('The query is too long (100 kB max).');

  let kind: 'read' | 'write';
  let reason: string | null;
  let statement: string;
  const d = dialectOf(type);
  if (d) {
    const c = classifySql(query, d);
    if (c.error) return refuse(c.error);
    ({ kind, reason, statement } = c);
  } else if (type === 'redis') {
    const p = parseRedis(query);
    if (p.error) return refuse(p.error);
    const keys = p.commands.find((w) => w[0].toUpperCase() === 'KEYS');
    if (keys && env === 'prod') return refuse('KEYS is blocked on prod — use SCAN 0 MATCH <pattern> COUNT 1000.');
    const bad = p.commands.find((w) => !redisCommandIsRead(w));
    kind = bad ? 'write' : 'read';
    reason = bad ? `${bad[0].toUpperCase()} is not on the read-command list` : null;
    statement = p.commands.map((w) => w.join(' ')).join('\n');
  } else {
    const p = parseMongo(query);
    if (p.error || !p.q) return refuse(p.error ?? 'Bad query.');
    ({ kind, reason } = classifyMongo(p.q));
    statement = query.trim();
  }

  if (kind === 'read') return { ...base, ok: true, kind, statement, error: null, summary: readSummary(type, limits) };
  if (env === 'prod') return refuse(`Prod sources are read-only — ${reason ?? 'this is not a read'}.`);
  return { ...base, ok: true, kind: 'write', statement, error: null, needsConfirm: true, summary: `${reason ?? 'write'} · runs only after you confirm · ${limits.timeoutSec} s timeout` };
}
