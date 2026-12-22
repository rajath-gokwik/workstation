// Data sources: shared types. Secrets never appear in any of these shapes.

export const SOURCE_TYPES = ['postgres', 'mysql', 'redis', 'clickhouse', 'mongodb', 'trino', 'sqlite'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const ENVS = ['prod', 'sandbox', 'local'] as const;
export type Env = (typeof ENVS)[number];

export const TYPE_LABEL: Record<SourceType, string> = {
  postgres: 'Postgres', mysql: 'MySQL', redis: 'Redis', clickhouse: 'ClickHouse', mongodb: 'MongoDB', trino: 'Trino', sqlite: 'Local SQLite',
};

export const DEFAULT_PORT: Record<SourceType, number | null> = {
  postgres: 5432, mysql: 3306, redis: 6379, clickhouse: 8443, mongodb: 27017, trino: 443, sqlite: null,
};

/** Non-secret per-type options, stored as JSON. */
export interface SourceOptions {
  /** TLS to the database (default on, except for local). */
  tls?: boolean;
  /** Skip certificate verification (self-signed). Sandbox/local only — refused for prod. */
  trustSelfSigned?: boolean;
  /** Extra CA certificate bundle (PEM file) to verify the server with. */
  caPath?: string | null;
  /** Runtime only, never saved or accepted from input: CA bundles picked from the host name (the Amazon RDS bundle). */
  hostCaFiles?: string[];
  /** SSH port on the bastion (default 22). */
  sshPort?: number | null;
  /** Trino catalog / schema. */
  catalog?: string | null;
  schema?: string | null;
  /** MongoDB auth database (default admin) and SRV lookup. */
  authSource?: string | null;
  srv?: boolean;
}

/** A personal source as stored (data_sources row). `db` is the file path for Local SQLite. */
export interface SourceRow {
  id: number;
  name: string;
  type: SourceType;
  env: Env;
  host: string | null;
  port: number | null;
  db: string | null;
  user: string | null;
  ssh_host: string | null;
  ssh_user: string | null;
  options_json: string;
  keychain_account: string;
  has_secret: number;
  created_at: string;
  updated_at: string;
}

/** What the API returns for a source. Never carries a secret. */
export interface SourceView {
  ref: string;
  name: string;
  type: SourceType;
  env: Env;
  host: string | null;
  port: number | null;
  db: string | null;
  user: string | null;
  ssh_host: string | null;
  ssh_user: string | null;
  options: SourceOptions;
  has_secret: boolean;
  cli: string | null;
  created_at: string | null;
  /** Last connection outcome this server run (null = not tried yet). */
  health?: SourceHealth | null;
}

export interface SourceHealth { ok: boolean; at: string; error: string | null; last_ok_at: string | null }

/** Form input for create / update / test. `password` only travels inbound and goes to the Keychain. */
export interface SourceInput {
  name: string;
  type: SourceType;
  env: Env;
  host: string | null;
  port: number | null;
  db: string | null;
  user: string | null;
  ssh_host: string | null;
  ssh_user: string | null;
  options: SourceOptions;
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  ms: number;
  /** Rows changed by a confirmed write, when the driver reports it. */
  affected?: number | null;
  notes?: string[];
  maskedColumns?: string[];
}

export interface TableInfo { name: string; rows: number | null; note?: string | null }
export interface ColumnInfo { name: string; type: string; nullable?: boolean | null }

export class DataError extends Error {
  constructor(message: string, readonly status = 400, readonly extra: Record<string, unknown> = {}) { super(message); }
}

/** TLS when the source doesn't say: on outside local, except Redis — GoKwik's ElastiCache clusters (prod and sandbox) run
 *  without in-transit encryption and drop a TLS handshake (30 Nov). Set TLS On for a Redis that needs it. */
export function defaultTls(type: string, env: 'prod' | 'sandbox' | 'local'): boolean {
  return type === 'redis' ? false : env !== 'local';
}

