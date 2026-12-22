// Driver registry. Each driver connects with plain params (host/port already point at the tunnel when there is one),
// enforces read-only at the session level when `readOnly`, caps rows at `rowCap` (fetching one more to report
// truncation) and stops at `timeoutMs`. Drivers are imported lazily so a broken optional module can't stop the server.
import type { ColumnInfo, SourceOptions, SourceType, TableInfo } from '../types.ts';

export interface ConnParams {
  type: SourceType;
  env: 'prod' | 'sandbox' | 'local';
  host: string;
  port: number;
  db: string | null;
  user: string | null;
  password: string | null;
  options: SourceOptions;
  timeoutMs: number;
}

export interface RunOpts {
  /** Enforce read-only in the database session (always true unless a write was confirmed). */
  readOnly: boolean;
  rowCap: number;
  timeoutMs: number;
}

export interface RawResult { columns: string[]; rows: unknown[][]; truncated: boolean; affected?: number | null; notes?: string[] }

export interface Driver {
  /** A short note for "Test connection", e.g. the server version. */
  ping(): Promise<string | null>;
  tables(): Promise<TableInfo[]>;
  columns(table: string): Promise<ColumnInfo[]>;
  run(statement: string, o: RunOpts): Promise<RawResult>;
  close(): Promise<void>;
}

export type DriverFactory = (p: ConnParams) => Promise<Driver>;

const loaders: Record<SourceType, () => Promise<DriverFactory>> = {
  postgres: async () => (await import('./postgres.ts')).connect,
  mysql: async () => (await import('./mysql.ts')).connect,
  redis: async () => (await import('./redis.ts')).connect,
  clickhouse: async () => (await import('./clickhouse.ts')).connect,
  mongodb: async () => (await import('./mongo.ts')).connect,
  trino: async () => (await import('./trino.ts')).connect,
  sqlite: async () => (await import('./sqlite.ts')).connect,
};

const overrides = new Map<SourceType, DriverFactory>();
/** Tests inject fake drivers per type; null restores the real one. */
export function setDriverFactory(type: SourceType, f: DriverFactory | null): void {
  if (f) overrides.set(type, f); else overrides.delete(type);
}

export async function openDriver(p: ConnParams): Promise<Driver> {
  const f = overrides.get(p.type) ?? (await loaders[p.type]());
  return f(p);
}

/** Makes a value JSON-safe for the API: dates → ISO, bigint → string, buffers → hex (truncated). */
export function cellValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const b = Buffer.from(v as Uint8Array);
    return `0x${b.subarray(0, 64).toString('hex')}${b.length > 64 ? '…' : ''}`;
  }
  if (typeof v === 'object') {
    try { return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))); } catch { return String(v); }
  }
  return v;
}

/** Rejects with a timeout error after `ms`, calling `onTimeout` (e.g. to cancel the query). */
export function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { try { onTimeout?.(); } catch { /* best effort */ } reject(new Error(`Query timed out after ${Math.round(ms / 1000)} s.`)); }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Validates a table name used in metadata lookups (schema.table, catalog.schema.table). */
export function safeIdent(name: string): string[] {
  const parts = name.split('.');
  if (!parts.length || parts.length > 3 || parts.some((p) => !/^[A-Za-z0-9_$-]{1,128}$/.test(p))) throw new Error(`Bad table name: ${name.slice(0, 80)}`);
  return parts;
}
