// Redis: commands run one by one (the guard already checked each against the read list). SCAN iterates its cursor
// until done, rowCap keys or the timeout — so "SCAN 0 MATCH x:* COUNT 1000" returns every match up to the cap.
import { Redis } from 'ioredis';
import { parseRedis } from '../guard.ts';
import { cellValue, type ConnParams, type Driver, type RawResult, type RunOpts } from './index.ts';
import { nodeTls } from '../tls.ts';
import { defaultTls } from '../types.ts';
import { msg } from '../../messages.ts';

const show = (v: unknown): unknown => (Array.isArray(v) ? JSON.stringify(v.map(cellValue)) : cellValue(v));

export async function connect(p: ConnParams): Promise<Driver> {
  const tls = nodeTls(p.env, { ...p.options, tls: p.options.tls ?? defaultTls('redis', p.env) });
  const r = new Redis({
    host: p.host, port: p.port, username: p.user || undefined, password: p.password ?? undefined, db: Number(p.db) || 0,
    tls, lazyConnect: true, connectTimeout: Math.min(p.timeoutMs, 15_000),
    maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: () => null, connectionName: 'workstation',
  });
  r.on('error', () => { /* surfaced by the command */ });
  try { await r.connect(); } catch (e) {
    // A server without TLS (e.g. ElastiCache with in-transit encryption off) just drops the TLS handshake: ioredis only
    // says "Connection is closed." (30 Nov, core Redis PROD). Say what to change.
    const m = (e as Error).message;
    if (tls && /connection is closed|ECONNRESET|socket disconnected|wrong version number/i.test(m)) throw new Error(`${m} — ${msg('data.redisTlsOff')}`);
    throw e;
  }

  async function scanAll(args: string[], cap: number, deadline: number): Promise<{ keys: string[]; truncated: boolean; pages: number }> {
    let cursor = args[0] ?? '0';
    const rest = args.slice(1);
    const keys: string[] = [];
    let pages = 0;
    do {
      if (Date.now() > deadline) return { keys: keys.slice(0, cap), truncated: true, pages };
      const [next, batch] = (await r.call('SCAN', cursor, ...rest)) as [string, string[]];
      pages++;
      for (const k of batch) keys.push(k);
      cursor = next;
      if (keys.length > cap) return { keys: keys.slice(0, cap), truncated: true, pages };
    } while (cursor !== '0');
    return { keys, truncated: false, pages };
  }

  return {
    async ping() {
      const info = String(await r.call('INFO', 'server'));
      const v = /redis_version:([^\r\n]+)/.exec(info)?.[1];
      return v ? `Redis ${v}` : null;
    },
    async tables() {
      // "Key families": prefixes of a bounded SCAN sample.
      const { keys } = await scanAll(['0', 'COUNT', '500'], 3000, Date.now() + Math.min(p.timeoutMs, 10_000));
      const fam = new Map<string, number>();
      for (const k of keys) {
        const m = /^([^:]*?[:_-])/.exec(k.replace(/\d{3,}.*$/, ''));
        const f = `${m ? m[1] : k.replace(/\d{3,}.*$/, '')}*`;
        fam.set(f, (fam.get(f) ?? 0) + 1);
      }
      return [...fam.entries()].sort((a, b) => b[1] - a[1]).slice(0, 200).map(([name, n]) => ({ name, rows: n, note: 'sampled' }));
    },
    async columns(family) {
      const { keys } = await scanAll(['0', 'MATCH', family, 'COUNT', '500'], 1, Date.now() + 5000);
      if (!keys.length) return [];
      const type = String(await r.call('TYPE', keys[0]));
      const ttl = Number(await r.call('TTL', keys[0]));
      return [{ name: 'type', type }, { name: 'ttl', type: ttl < 0 ? 'no expiry' : `${ttl} s (sample)` }];
    },
    async run(statement: string, o: RunOpts): Promise<RawResult> {
      const { commands, error } = parseRedis(statement);
      if (error) throw new Error(error);
      const deadline = Date.now() + o.timeoutMs;
      const one = commands.length === 1;
      const out: unknown[][] = [];
      const notes: string[] = [];
      let truncated = false;
      for (const words of commands) {
        const cmd = words[0].toUpperCase();
        if (cmd === 'SCAN') {
          const s = await scanAll(words.slice(1), o.rowCap, deadline);
          notes.push(`${s.pages} SCAN page(s)`);
          truncated ||= s.truncated;
          if (one) return { columns: ['key'], rows: s.keys.map((k) => [k]), truncated: s.truncated, notes };
          out.push([words.join(' '), `${s.keys.length}${s.truncated ? '+' : ''} key(s)`]);
          continue;
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('Query timed out.');
        const v = await Promise.race([
          r.call(cmd, ...words.slice(1)),
          new Promise((_, rej) => setTimeout(() => rej(new Error('Query timed out.')), left).unref()),
        ]);
        if (one && Array.isArray(v)) {
          const pairs = ['HGETALL', 'CONFIG', 'XINFO'].includes(cmd) || (cmd === 'ZRANGE' && words.some((w) => w.toUpperCase() === 'WITHSCORES'));
          if (pairs) {
            const rows: unknown[][] = [];
            for (let i = 0; i + 1 < v.length; i += 2) rows.push([cellValue(v[i]), show(v[i + 1])]);
            return { columns: ['field', 'value'], rows: rows.slice(0, o.rowCap), truncated: rows.length > o.rowCap };
          }
          return { columns: ['#', 'value'], rows: v.slice(0, o.rowCap).map((x, i) => [i, show(x)]), truncated: v.length > o.rowCap };
        }
        if (one) return { columns: ['result'], rows: [[show(v)]], truncated: false };
        out.push([words.join(' '), show(v)]);
      }
      return { columns: ['command', 'result'], rows: out, truncated, notes };
    },
    async close() { r.disconnect(); },
  };
}
