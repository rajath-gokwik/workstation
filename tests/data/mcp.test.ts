import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, expect, it } from 'vitest';
import { createMcpHandler, MCP_SERVER_NAME, MCP_TOOLS, mcpConfigFor, type McpBackend } from '../../server/data/mcp.ts';
import { DATA_MCP_TOOLS, PERMITTED_INVENTORY, ALLOWED_TOOLS, checkToolList } from '../../server/toolPolicy.ts';

const backend = (over: Partial<McpBackend> = {}): McpBackend => ({
  describe: async (t) => [{ name: 'id', type: 'integer' }, { name: `${t}_x`, type: 'text' }],
  query: async () => ({ columns: ['phone'], rows: [['[masked:ab12]']], rowCount: 1, truncated: false, ms: 3, maskedColumns: ['phone'] }),
  ...over,
});

describe('MCP tool contract', () => {
  it('exposes exactly describe_table and run_readonly_query, and the allowlist names them exactly', () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual(['describe_table', 'run_readonly_query']);
    expect(DATA_MCP_TOOLS).toEqual(MCP_TOOLS.map((t) => `mcp__${MCP_SERVER_NAME}__${t.name}`));
    for (const t of DATA_MCP_TOOLS) { expect(PERMITTED_INVENTORY.has(t)).toBe(true); expect(ALLOWED_TOOLS).toContain(t); }
    // nothing else from our server is permitted
    expect(checkToolList([`mcp__${MCP_SERVER_NAME}__run_query`]).ok).toBe(false);
    expect(checkToolList([`mcp__${MCP_SERVER_NAME}__run_write_query`]).ok).toBe(false);
  });

  it('handles initialize, tools/list and notifications', async () => {
    const h = createMcpHandler('7', backend());
    expect(await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).toMatchObject({
      id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'workstation-data' } },
    });
    expect(await h({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    const list = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect((list!.result as { tools: { name: string; inputSchema: { required: string[] } }[] }).tools.map((t) => [t.name, t.inputSchema.required])).toEqual([
      ['describe_table', ['source', 'table']], ['run_readonly_query', ['source', 'query']],
    ]);
    expect(await h({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).toMatchObject({ error: { code: -32601 } });
  });

  it('calls the backend, scoped to the one source; errors are tool errors', async () => {
    const h = createMcpHandler('7', backend({ query: async () => { throw new Error('Prod sources are read-only — UPDATE is not a read.'); } }));
    const d = await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'describe_table', arguments: { source: '7', table: 'orders' } } });
    expect(JSON.parse((d!.result as { content: { text: string }[] }).content[0].text)).toEqual({ table: 'orders', columns: [{ name: 'id', type: 'integer' }, { name: 'orders_x', type: 'text' }] });
    const other = await h({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_readonly_query', arguments: { source: '8', query: 'SELECT 1' } } });
    expect(other!.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('only use source "7"') }] });
    const w = await h({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_readonly_query', arguments: { source: '7', query: 'UPDATE t SET a=1' } } });
    expect(w!.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/read-only/) }] });
  });

  it('the --mcp-config has no secrets and points at this file', () => {
    const cfg = JSON.parse(mcpConfigFor({ port: 4310, dataDir: '/x/data', ref: '7', conversationId: 3 }));
    const s = cfg.mcpServers['workstation-data'];
    expect(s.command).toBe(process.execPath);
    expect(s.args.at(-1)).toMatch(/server\/data\/mcp\.ts$/);
    expect(s.env).toEqual({ ONCALL_DATA_API: 'http://127.0.0.1:4310', ONCALL_DATA_DIR: '/x/data', ONCALL_DATA_REF: '7', ONCALL_DATA_CONVERSATION: '3' });
    expect(JSON.stringify(cfg)).not.toMatch(/token|password|secret/i);
  });

  it('runs as a real stdio process and forwards to the console with the bearer token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oncall-mcp-'));
    fs.writeFileSync(path.join(dir, 'token'), 'tok-123\n');
    const seen: { url: string; auth: string; body: string }[] = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        seen.push({ url: req.url ?? '', auth: req.headers.authorization ?? '', body });
        res.setHeader('content-type', 'application/json');
        if (req.url?.includes('/columns')) res.end(JSON.stringify({ columns: [{ name: 'id', type: 'int' }] }));
        else res.end(JSON.stringify({ columns: ['n'], rows: [[2]], rowCount: 1, truncated: false, ms: 1, maskedColumns: [] }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    const cfg = JSON.parse(mcpConfigFor({ port, dataDir: dir, ref: '7', conversationId: 3 })).mcpServers['workstation-data'];
    const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: child.stdout! });
    const replies: Record<string, unknown>[] = [];
    const next = () => new Promise<Record<string, unknown>>((resolve) => rl.once('line', (l) => { const m = JSON.parse(l); replies.push(m); resolve(m); }));
    const send = (m: object) => child.stdin!.write(JSON.stringify(m) + '\n');
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
      expect(await next()).toMatchObject({ id: 1, result: { serverInfo: { name: 'workstation-data' } } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'describe_table', arguments: { source: '7', table: 'orders' } } });
      expect(JSON.stringify(await next())).toContain('\\"id\\"');
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_readonly_query', arguments: { source: '7', query: 'SELECT count(*) AS n FROM t' } } });
      expect(JSON.stringify(await next())).toContain('rowCount');
      expect(seen.map((s) => s.url)).toEqual(['/api/data/agent/7/columns?table=orders', '/api/data/agent/7/query']);
      expect(seen.every((s) => s.auth === 'Bearer tok-123')).toBe(true);
      expect(JSON.parse(seen[1].body)).toEqual({ query: 'SELECT count(*) AS n FROM t', conversationId: 3 });
    } finally {
      child.kill();
      srv.close();
    }
  }, 20_000);
});
