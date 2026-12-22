import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSpawner } from '../server/claude.ts';
import { reportsDir } from '../server/reports.ts';
import { runExactCall } from '../server/executor.ts';
import { joinFiles, parseCsv, QUERY_OUTPUT_TOKENS, saveQuery, summarizeFile, toCsv } from '../server/reportTools.ts';
import { argAfter, fakeClaude, init, result, tmpCtx, toolResult, toolUse, type FakeCall } from './helpers.ts';

afterEach(() => setSpawner(null));
const RUN_QUERY = 'mcp__plugin_kwikscout_kwik-db__run_query';
const plannedInput = (c: FakeCall) => JSON.parse(c.prompt.slice(c.prompt.indexOf('{')));

function issue() {
  const ctx = tmpCtx();
  const id = ctx.store.insertIssue({ source: 'jira', external_id: 'CHECKOUT-4', title: 'One8 refunds' })!;
  return { ctx, id, dir: reportsDir(ctx.dataDir, id) };
}
/** A helper run that makes exactly the planned run_query call and gets `rows` back. */
const queryReturns = (rows: unknown) => fakeClaude((c) => [init([argAfter(c, '--allowedTools')]), toolUse(RUN_QUERY, plannedInput(c)), toolResult(JSON.stringify(rows)), result('ok')]);

describe('CSV', () => {
  it('round-trips commas, quotes and newlines', () => {
    const rows = [{ a: 'x, y', b: 'say "hi"' }, { a: 'line1\nline2', b: '' }];
    expect(parseCsv(toCsv(['a', 'b'], rows))).toEqual({ header: ['a', 'b'], rows });
  });
});

describe('save_query', () => {
  it('runs the query in a single-tool helper run and writes the rows to a CSV (they never come back in full)', async () => {
    const { ctx, id, dir } = issue();
    const calls = queryReturns([{ order: '1001', reason: 'oos' }, { order: '1002', reason: 'price' }]);
    const out = await saveQuery(ctx, id, { source: 'lakehouse', sql: 'SELECT order, reason FROM t WHERE x', file: 'refunds.csv' });
    expect(argAfter(calls[0], '--allowedTools')).toBe(RUN_QUERY);
    expect(plannedInput(calls[0])).toEqual({ source: 'lakehouse', sql: 'SELECT order, reason FROM t WHERE x' });
    expect(out).toMatchObject({ file: 'refunds.csv', rows_written: 2, total_rows_in_file: 2, capped: false });
    expect(fs.readFileSync(path.join(dir, 'refunds.csv'), 'utf8')).toBe('order,reason\n1001,oos\n1002,price\n');
  });

  it('appends pages, flags the 500-row cap, refuses bad files and passes query errors back', async () => {
    const { ctx, id, dir } = issue();
    queryReturns([{ order: '1', reason: 'a' }]);
    await saveQuery(ctx, id, { source: 's', sql: 'q1', file: 'r.csv' });
    queryReturns(Array.from({ length: 500 }, (_, i) => ({ order: String(i), reason: 'b' })));
    const p2 = await saveQuery(ctx, id, { source: 's', sql: 'q2', file: 'r.csv', append: true });
    expect(p2).toMatchObject({ rows_written: 500, total_rows_in_file: 501, capped: true });
    expect(parseCsv(fs.readFileSync(path.join(dir, 'r.csv'), 'utf8')).rows).toHaveLength(501);
    queryReturns([{ other: 'x' }]);
    await expect(saveQuery(ctx, id, { source: 's', sql: 'q3', file: 'r.csv', append: true })).rejects.toThrow(/columns the file doesn't/);
    await expect(saveQuery(ctx, id, { source: 's', sql: 'q', file: '../x.csv' })).rejects.toThrow(/plain name ending in .csv/);
    await expect(saveQuery(ctx, id, { source: 's', sql: 'q', find: {}, file: 'a.csv' })).rejects.toThrow(/exactly one of sql/);
    fakeClaude((c) => [init([RUN_QUERY]), toolUse(RUN_QUERY, plannedInput(c)), toolResult('Trino query error: bad column', 'tu1', true), result('x')]);
    await expect(saveQuery(ctx, id, { source: 's', sql: 'q4', file: 'b.csv' })).rejects.toThrow(/query refused: Trino query error/);
  });
});

describe('save_query output size (#14)', () => {
  it('raises the helper run\'s MCP output limit so a full 500-row page reaches the CSV', async () => {
    const { ctx, id, dir } = issue();
    // ~200 wide order rows were over Claude Code's default 25,000-token MCP output limit.
    const rows = Array.from({ length: 500 }, (_, i) => ({ id: String(100000 + i), merchant: 'm-'.repeat(20), status: 'refunded', reason: 'out of stock '.repeat(8), created_at: '2026-11-20T10:00:00Z' }));
    const calls = queryReturns(rows);
    const out = await saveQuery(ctx, id, { source: 's', sql: 'SELECT * FROM orders', file: 'big.csv' });
    expect(Number(calls[0].env?.MAX_MCP_OUTPUT_TOKENS)).toBeGreaterThanOrEqual(QUERY_OUTPUT_TOKENS);
    expect(QUERY_OUTPUT_TOKENS).toBeGreaterThan(JSON.stringify(rows).length / 2); // well above 500 rows this wide
    expect(out).toMatchObject({ rows_written: 500, capped: true });
    expect(parseCsv(fs.readFileSync(path.join(dir, 'big.csv'), 'utf8')).rows).toHaveLength(500);
  });

  it('a step whose connector is still connecting (tool missing, no call made) runs again; nothing was sent (1 Dec)', async () => {
    const T = 'mcp__claude_ai_Atlassian__addCommentToJiraIssue';
    const pending = { type: 'system', subtype: 'init', session_id: 's', tools: [], mcp_servers: [{ name: 'claude.ai Atlassian', status: 'pending' }] };
    const calls = fakeClaude((c, n) => (n < 2 ? [pending, result('The Atlassian connector is still connecting.')] : [init([T]), toolUse(T, plannedInput(c)), toolResult('ok'), result('ok')]));
    const { ctx, id } = issue();
    const r = await runExactCall(ctx, id, T, { issueIdOrKey: 'CHECKOUT-4', commentBody: 'x' });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(3);
    // A model that answers in text instead of calling (CHECKOUT-30676) runs again too: 3 tries, then it fails.
    const never = fakeClaude(() => [init([T]), result('<invoke name="x">')]);
    expect((await runExactCall(ctx, id, T, { issueIdOrKey: 'CHECKOUT-4', commentBody: 'x' })).ok).toBe(false);
    expect(never).toHaveLength(3);
  });

  it('other exact calls get no extra environment', async () => {
    const calls = fakeClaude((c) => [init([argAfter(c, '--allowedTools')]), toolUse(argAfter(c, '--allowedTools'), plannedInput(c)), toolResult('ok'), result('ok')]);
    const { ctx, id } = issue();
    await runExactCall(ctx, id, 'mcp__claude_ai_Atlassian__getJiraIssue', { issueIdOrKey: 'CHECKOUT-4' });
    expect(calls[0].env).toBeUndefined();
  });

  it('says plainly when the result was still cut by the CLI', async () => {
    const { ctx, id } = issue();
    fakeClaude((c) => [init([RUN_QUERY]), toolUse(RUN_QUERY, plannedInput(c)), toolResult('Error: result (912,000 characters) exceeds maximum allowed tokens. Failed to save output to file'), result('x')]);
    await expect(saveQuery(ctx, id, { source: 's', sql: 'q', file: 'c.csv' })).rejects.toThrow(/too large to pass through in one call/);
  });
});

describe('join_files and summarize_file', () => {
  it('left-joins with lists for several matches, and summarizes list items separately', () => {
    const { ctx, id, dir } = issue();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'refunds.csv'), 'order,reason,amount\n1,oos,100\n2,oos,50\n3,price,20\n');
    fs.writeFileSync(path.join(dir, 'items.csv'), 'order_id,product\n1,Shoe A\n1,Sock B\n2,Shoe A\n2,Shoe A\n');
    const j = joinFiles(ctx, id, { left: 'refunds.csv', right: 'items.csv', left_on: 'order', right_on: 'order_id', columns: ['product'], out: 'report.csv' });
    expect(j).toMatchObject({ rows: 3, matched: 2, unmatched: 1 });
    const rows = parseCsv(fs.readFileSync(path.join(dir, 'report.csv'), 'utf8')).rows;
    expect(rows.map((r) => r.product)).toEqual(['Shoe A; Sock B', 'Shoe A', '']);
    const s = summarizeFile(ctx, id, { file: 'report.csv', group_by: 'product', split_lists: true, where_column: 'reason', where_equals: 'oos', sum: 'amount' });
    expect(s.top).toEqual([{ value: 'Shoe A', count: 2, sum: 150 }, { value: 'Sock B', count: 1, sum: 100 }]);
    expect(() => joinFiles(ctx, id, { left: 'refunds.csv', right: 'missing.csv', left_on: 'order', right_on: 'x', out: 'o.csv' })).toThrow(/isn't in this issue's reports folder/);
  });
});

describe('report tools in the oncall-console MCP', () => {
  it('an issue session lists the three report tools and forwards them to the issue routes', async () => {
    const { createHandler, ISSUE_TOOLS, SESSION_TOOLS } = await import('../server/sessions/mcp.ts');
    for (const t of ['save_query', 'join_files', 'summarize_file']) {
      expect(ISSUE_TOOLS.map((x) => x.name)).toContain(t);
      expect(SESSION_TOOLS.map((x) => x.name)).not.toContain(t);
    }
    const seen: string[] = [];
    const h = createHandler({ type: 'issue', id: 4 }, async (tool, args) => { seen.push(`${tool}:${JSON.stringify(args)}`); return { ok: 1 }; });
    const r = await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'summarize_file', arguments: { file: 'a.csv', group_by: 'x' } } });
    expect(JSON.stringify(r)).toContain('ok');
    expect(seen).toEqual(['summarize_file:{"file":"a.csv","group_by":"x"}']);
  });
});
