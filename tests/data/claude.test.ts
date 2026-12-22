// The NL→query assistant, with the claude process faked.
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setSpawner } from '../../server/claude.ts';
import { DataAssistant, extractQuery } from '../../server/data/assistant.ts';
import { DataService } from '../../server/data/service.ts';
import type { Ctx } from '../../server/runs.ts';
import { DATA_MCP_TOOLS } from '../../server/toolPolicy.ts';
import { argAfter, fakeClaude, init, result, SAFE_TOOLS, text, tmpCtx } from '../helpers.ts';

let ctx: Ctx;
let svc: DataService;

beforeEach(() => { ctx = tmpCtx(); svc = new DataService(ctx); });
afterEach(() => { setSpawner(null); svc.close(); ctx.store.close(); });

const waitIdle = async (a: DataAssistant, id: number) => { for (let i = 0; i < 200 && a.isBusy(id); i++) await new Promise((r) => setTimeout(r, 10)); };

describe('NL → query assistant', () => {
  function sqliteSource(env: 'prod' | 'sandbox' = 'prod') {
    const file = path.join(ctx.dataDir, 'a.db');
    const d = new DatabaseSync(file);
    d.exec("CREATE TABLE IF NOT EXISTS customers (id INTEGER, phone TEXT, city TEXT); DELETE FROM customers; INSERT INTO customers VALUES (1, '9876543210', 'Pune')");
    d.close();
    return svc.create({ name: 'Local shop', type: 'sqlite', env, host: null, port: null, db: file, user: null, ssh_host: null, ssh_user: null, options: {} }, null);
  }

  it('first turn: read-only policy + our MCP server, schema names in the preamble, query extracted', async () => {
    const src = await sqliteSource();
    const a = new DataAssistant(ctx, svc);
    const conv = a.latest(src.ref);
    const calls = fakeClaude(() => [init([...SAFE_TOOLS, ...DATA_MCP_TOOLS], 'sess-d'), text('Counting by city.'),
      result('Counting customers per city.\n\n```sql\nSELECT city, count(*) FROM customers GROUP BY city\n```', 'sess-d')]);
    await a.send(conv.id, 'customers per city');
    await waitIdle(a, conv.id);
    const c = calls[0];
    const mcp = JSON.parse(argAfter(c, '--mcp-config'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['workstation-data']);
    expect(mcp.mcpServers['workstation-data'].env.ONCALL_DATA_REF).toBe(src.ref);
    expect(c.args).toEqual(expect.arrayContaining(DATA_MCP_TOOLS));
    expect(c.args).toContain('Edit'); // still the read-only policy: writes disallowed
    expect(c.prompt).toContain('Tables / collections (names only): customers');
    expect(c.prompt).toContain('environment prod (always read-only)');
    expect(c.prompt).toContain(`source: "${src.ref}"`);
    expect(c.prompt).not.toContain('9876543210');
    const msgs = svc.db.messages(conv.id);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1].query).toBe('SELECT city, count(*) FROM customers GROUP BY city');
    expect(svc.db.getConversation(conv.id)!.session_id).toBe('sess-d');
    expect(svc.db.getConversation(conv.id)!.title).toBe('customers per city');

    // Second turn resumes the session without the preamble.
    const calls2 = fakeClaude(() => [init([...SAFE_TOOLS, ...DATA_MCP_TOOLS], 'sess-d'), result('ok', 'sess-d')]);
    await a.send(conv.id, 'only Pune');
    await waitIdle(a, conv.id);
    expect(argAfter(calls2[0], '--resume')).toBe('sess-d');
    expect(calls2[0].prompt).toBe('only Pune');
  });

  it('fails closed when an unknown tool shows up in the inventory', async () => {
    const src = await sqliteSource();
    const a = new DataAssistant(ctx, svc);
    const conv = a.latest(src.ref);
    fakeClaude(() => [init([...SAFE_TOOLS, 'mcp__workstation-data__run_write_query']), result('x')]);
    await a.send(conv.id, 'hi');
    await waitIdle(a, conv.id);
    expect(ctx.policy.status).toBe('failed');
    expect(svc.db.messages(conv.id).at(-1)!.role).toBe('system');
  });

  it('"Ask Claude about these results" sends masked rows only', async () => {
    const src = await sqliteSource('sandbox');
    const a = new DataAssistant(ctx, svc);
    const conv = a.latest(src.ref);
    const run = await svc.run(src.ref, { query: 'SELECT phone, city FROM customers', conversationId: conv.id });
    expect(run.result.rows).toEqual([['9876543210', 'Pune']]); // Rajath sees the real value
    const calls = fakeClaude(() => [init([...SAFE_TOOLS, ...DATA_MCP_TOOLS]), result('One customer in Pune.')]);
    a.askAboutResults(conv.id, run.historyId, null);
    await waitIdle(a, conv.id);
    expect(calls[0].prompt).toContain('Pune');
    expect(calls[0].prompt).not.toContain('9876543210');
    expect(calls[0].prompt).toMatch(/\[masked:[0-9a-f]{4}\]/);
    expect(calls[0].prompt).toMatch(/DATA-[0-9a-f]+/); // fenced as untrusted data
  });

  it('refuses while the tool policy has not passed', async () => {
    const src = await sqliteSource();
    const a = new DataAssistant(ctx, svc);
    ctx.policy = { ...ctx.policy, status: 'failed', reason: 'x' };
    await expect(a.send(a.latest(src.ref).id, 'hi')).rejects.toThrow(/Tool policy failed/);
  });

  it('extracts the last fenced query', () => {
    expect(extractQuery('a\n```sql\nSELECT 1\n```\nb\n```sql\nSELECT 2\n```')).toBe('SELECT 2');
    expect(extractQuery('```redis\nSCAN 0 MATCH x:* COUNT 100\n```')).toBe('SCAN 0 MATCH x:* COUNT 100');
    expect(extractQuery('```json\n{"collection":"o"}\n```')).toBe('{"collection":"o"}');
    expect(extractQuery('no query here')).toBeNull();
    expect(extractQuery('```bash\nrm -rf /\n```')).toBeNull();
  });
});
