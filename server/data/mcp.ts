// The console's local stdio MCP server for data conversations ("oncall-data"), started by claude via --mcp-config.
// Exactly two tools: describe_table and run_readonly_query. It is scoped to ONE source (env ONCALL_DATA_REF) and is a
// thin forwarder: the console server runs the guards (reads only, any env), caps rows and masks PII before anything
// comes back. It never sees a password. The bearer token is read from the data dir (never passed in argv).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { ColumnInfo, QueryResult } from './types.ts';

export const MCP_SERVER_NAME = 'workstation-data';

export interface McpBackend {
  describe(table: string): Promise<ColumnInfo[]>;
  query(query: string): Promise<QueryResult>;
}

export const MCP_TOOLS = [
  {
    name: 'describe_table',
    description: 'Columns and types of one table (or Mongo collection / Redis key family) in this conversation\'s data source.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['source', 'table'],
      properties: { source: { type: 'string', description: 'The source ref given in the conversation preamble.' }, table: { type: 'string' } },
    },
  },
  {
    name: 'run_readonly_query',
    description: 'Run ONE read-only query on this conversation\'s data source to check your work. Writes and multiple statements are refused. '
      + 'Rows are capped (small) and personal data (phones, emails, names, addresses) comes back masked as [masked:xxxx].',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['source', 'query'],
      properties: { source: { type: 'string', description: 'The source ref given in the conversation preamble.' }, query: { type: 'string', description: 'SQL, Redis commands, or a Mongo JSON query.' } },
    },
  },
];

type Json = Record<string, unknown>;
const ok = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const err = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolOut = (text: string, isError = false) => ({ content: [{ type: 'text', text }], isError });

/** JSON-RPC handler (MCP 2024-11 / 2025 compatible subset): initialize, ping, tools/list, tools/call. */
export function createMcpHandler(scopeRef: string, backend: McpBackend): (msg: Json) => Promise<Json | null> {
  return async (msg) => {
    const { id, method } = msg;
    const params = (msg.params ?? {}) as Json;
    const isNotification = id === undefined || id === null;
    switch (method) {
      case 'initialize':
        return ok(id, {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: '1.0.0' },
          instructions: `Read-only access to one data source (${scopeRef}). Results are masked and capped.`,
        });
      case 'ping': return ok(id, {});
      case 'tools/list': return ok(id, { tools: MCP_TOOLS });
      case 'tools/call': {
        const name = params.name;
        const args = (params.arguments ?? {}) as Json;
        if (args.source !== scopeRef) return ok(id, toolOut(`This conversation can only use source "${scopeRef}" — pass source: "${scopeRef}".`, true));
        try {
          if (name === 'describe_table') {
            if (typeof args.table !== 'string' || !args.table) return ok(id, toolOut('Give a table name.', true));
            const cols = await backend.describe(args.table);
            return ok(id, toolOut(JSON.stringify({ table: args.table, columns: cols })));
          }
          if (name === 'run_readonly_query') {
            if (typeof args.query !== 'string' || !args.query.trim()) return ok(id, toolOut('Give a query.', true));
            const r = await backend.query(args.query);
            return ok(id, toolOut(JSON.stringify({ columns: r.columns, rows: r.rows, rowCount: r.rowCount, truncated: r.truncated, maskedColumns: r.maskedColumns ?? [], ms: r.ms })));
          }
          return err(id, -32602, `Unknown tool: ${String(name)}`);
        } catch (e) {
          return ok(id, toolOut((e as Error).message || 'failed', true));
        }
      }
      default:
        if (isNotification) return null; // notifications/initialized, cancelled, …
        return err(id, -32601, `Method not found: ${String(method)}`);
    }
  };
}

/** Backend that calls the console's agent endpoints on loopback with the bearer token. */
export function httpBackend(api: string, ref: string, token: string, conversationId: number | null): McpBackend {
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${api}${p}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120_000),
    });
    const data = (await res.json().catch(() => ({}))) as Json;
    if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
    return data;
  };
  const base = `/api/data/agent/${encodeURIComponent(ref)}`;
  return {
    describe: async (table) => (await call('GET', `${base}/columns?table=${encodeURIComponent(table)}`)).columns as ColumnInfo[],
    query: async (query) => (await call('POST', `${base}/query`, { query, conversationId })) as unknown as QueryResult,
  };
}

/** The --mcp-config JSON for one conversation. No secrets: the server reads the token from the data dir itself. */
export function mcpConfigFor(o: { port: number; dataDir: string; ref: string; conversationId: number }): string {
  // tsx's ESM loader (its package export "."), resolved from this repo so it works from any cwd.
  const tsx = pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs')).href;
  return JSON.stringify({
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: 'stdio',
        command: process.execPath,
        args: ['--no-warnings', '--import', tsx, path.join(import.meta.dirname, 'mcp.ts')],
        env: {
          ONCALL_DATA_API: `http://127.0.0.1:${o.port}`, ONCALL_DATA_DIR: o.dataDir, ONCALL_DATA_REF: o.ref,
          ONCALL_DATA_CONVERSATION: String(o.conversationId),
        },
      },
    },
  });
}

async function main(): Promise<void> {
  const api = process.env.ONCALL_DATA_API ?? '';
  const ref = process.env.ONCALL_DATA_REF ?? '';
  const dir = process.env.ONCALL_DATA_DIR ?? '';
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(api) || !ref || !dir) { process.stderr.write(`${MCP_SERVER_NAME}: missing env\n`); process.exit(2); }
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
  const conv = Number(process.env.ONCALL_DATA_CONVERSATION);
  const handle = createMcpHandler(ref, httpBackend(api, ref, token, Number.isInteger(conv) ? conv : null));
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg: Json;
    try { msg = JSON.parse(line); } catch { process.stdout.write(JSON.stringify(err(null, -32700, 'Parse error')) + '\n'); return; }
    void handle(msg).then((res) => { if (res) process.stdout.write(JSON.stringify(res) + '\n'); });
  });
  rl.on('close', () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
