// Plain English → query. Each source has conversations; each conversation is one resumable Claude session. Runs are
// read-only (the normal read-only tool policy); personal sources add the console's own MCP server so Claude can look
// at columns and try reads (guarded, capped, PII-masked). Claude proposes the final query in a fenced block; Rajath
// runs it from the UI — Claude never runs the final query and never writes.
import { bus } from '../events.ts';
import { untrusted } from '../prompts.ts';
import { agentRun, policyBlock, type Ctx } from '../runs.ts';
import { READ_ONLY_FLAGS } from '../toolPolicy.ts';
import { dataConfig } from './config.ts';
import type { ConversationRow } from './db.ts';
import { fenceOf, langOf } from './guard.ts';
import { maskResult, resultToText } from './mask.ts';
import { MCP_SERVER_NAME, mcpConfigFor } from './mcp.ts';
import type { DataService, Resolved } from './service.ts';
import { DataError, TYPE_LABEL } from './types.ts';

const FENCE = /```([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)```/g;
const QUERY_LANGS = new Set(['', 'sql', 'postgres', 'postgresql', 'mysql', 'clickhouse', 'trino', 'sqlite', 'redis', 'json', 'mongodb', 'mongo', 'js', 'javascript']);

/** The last fenced query block in Claude's answer (the proposal), or null. */
export function extractQuery(text: string): string | null {
  let found: string | null = null;
  for (const m of text.matchAll(FENCE)) if (QUERY_LANGS.has(m[1].toLowerCase()) && m[2].trim()) found = m[2].trim();
  return found;
}

function formatRules(r: Resolved): string {
  const t = r.view.type;
  if (t === 'mongodb') {
    return 'Queries are ONE JSON object (Extended JSON for ObjectId/dates): {"collection": "...", "op": "find" | "aggregate" | "countDocuments", "filter": {...}, "projection": {...}, "sort": {...}, "limit": 50, "pipeline": [...]}. Never $out/$merge/$where.';
  }
  if (t === 'redis') return 'Queries are Redis commands, one per line (at most 20). Read commands only; use SCAN 0 MATCH <pattern> COUNT 1000 — never KEYS.';
  return `Queries are ONE ${langOf(t).replace('SQL · ', '')} SQL statement (no multiple statements, no comments needed).`;
}

export function preamble(r: Resolved, tables: string[] | null, tablesError: string | null, rowCap: number, agentRowCap: number): string {
  const v = r.view;
  const tableList = tables
    ? (tables.length ? `${tables.slice(0, 400).join(', ')}${tables.length > 400 ? `, … (${tables.length} in all)` : ''}` : '(none found)')
    : `(not loaded: ${tablesError ?? 'unknown'})`;
  const head = [
    'You help the user query ONE data source from their Workstation. Read-only: never try to change data, and never ask for or',
    'mention credentials (you never see them).',
    '',
    `Source: "${v.name}" — ${TYPE_LABEL[v.type]}, environment ${v.env}${v.env === 'prod' ? ' (always read-only)' : ''}.`,
    formatRules(r),
    `Tables / collections (names only): ${tableList}`,
  ];
  const tools = [
    `Tools: mcp__${MCP_SERVER_NAME}__describe_table(source: "${v.ref}", table) for columns, and`,
    `mcp__${MCP_SERVER_NAME}__run_readonly_query(source: "${v.ref}", query) to try a read (at most ${agentRowCap} rows; phones, emails, names`,
    'and addresses come back masked). Use them to check names and self-correct; keep it to a few calls. Use no other tools.',
  ];
  return [
    ...head, '', ...tools, '',
    'How to answer: one or two plain sentences on what the query does (and anything surprising you found), then the final',
    `query in ONE fenced block marked \`\`\`${fenceOf(v.type)}. The user reviews it and runs it themselves (results capped at ${rowCap} rows).`,
    v.env === 'prod' ? 'This is prod: propose reads only.' : 'If they explicitly ask for a write, propose it; Workstation makes them confirm before it runs.',
    'Never paste personal data from tool results into your answer.',
    '',
    "the user's request:",
  ].join('\n');
}

export class DataAssistant {
  private busy = new Set<number>();

  constructor(private ctx: Ctx, private svc: DataService) {}

  isBusy(conversationId: number): boolean { return this.busy.has(conversationId); }

  conversation(id: number): ConversationRow {
    const c = this.svc.db.getConversation(id);
    if (!c) throw new DataError('No such conversation.', 404);
    return c;
  }

  /** Latest conversation for a source (created if there is none). */
  latest(ref: string): ConversationRow {
    this.svc.resolve(ref);
    return this.svc.db.conversations(ref)[0] ?? this.svc.db.createConversation(ref);
  }

  async send(conversationId: number, text: string): Promise<void> {
    const c = this.conversation(conversationId);
    if (!text.trim()) throw new DataError('Empty message.');
    if (text.length > 20_000) throw new DataError('Message too long.');
    const r = this.svc.resolve(c.source_ref);
    if (this.svc.db.messages(c.id).length === 0) this.svc.db.updateConversation(c.id, { title: text.trim().replace(/\s+/g, ' ').slice(0, 60) });
    let prompt = text.trim();
    if (!c.session_id) {
      let tables: string[] | null = null;
      let tablesError: string | null = null;
      try { tables = (await this.svc.tables(c.source_ref)).map((t) => t.name); } catch (e) { tablesError = (e as Error).message.slice(0, 200); }
      const cfg = dataConfig(this.ctx);
      prompt = `${preamble(r, tables, tablesError, cfg.rowCap, cfg.agentRowCap)}\n${prompt}`;
    }
    this.start(c, text.trim(), prompt);
  }

  /** Sends the (masked) result of an earlier run to Claude. */
  askAboutResults(conversationId: number, historyId: number, question: string | null): void {
    const c = this.conversation(conversationId);
    const h = this.svc.db.getHistory(historyId);
    if (!h || h.source_ref !== c.source_ref) throw new DataError('No such query run for this source.', 404);
    const result = this.svc.result(historyId);
    if (!result) throw new DataError('That result is no longer in memory — run the query again.', 410);
    const r = this.svc.resolve(c.source_ref);
    const masked = maskResult(result);
    const q = question?.trim() || 'What do these results show? Point out anything unusual.';
    const shown = `${q}\n\n(about run #${historyId}: ${result.rowCount} row(s)${result.truncated ? ', capped' : ''}, sent masked)`;
    const body = untrusted('the masked result of a query the user ran on this source', `Query:\n${h.query}\n\nResult (tab-separated):\n${resultToText(masked)}`);
    const prompt = c.session_id ? `${body}\n\n${q}` : `${preamble(r, null, 'see the query', dataConfig(this.ctx).rowCap, dataConfig(this.ctx).agentRowCap)}\n${body}\n\n${q}`;
    this.start(c, shown, prompt, historyId);
  }

  private start(c: ConversationRow, shown: string, prompt: string, historyId: number | null = null): void {
    const blocked = policyBlock(this.ctx);
    if (blocked) throw new DataError(blocked, 409);
    if (this.busy.has(c.id)) throw new DataError('Claude is still answering the last message.', 409);
    this.busy.add(c.id);
    const { db } = this.svc;
    db.addMessage(c.id, 'user', shown, null, historyId);
    const pub = (what: 'conversation' | 'stream' | 'stream_end', text?: string) => bus.publish({ type: 'data', what, ref: c.source_ref, conversationId: c.id, text });
    pub('conversation');
    const mcpConfig = mcpConfigFor({ port: this.ctx.config.port, dataDir: this.ctx.dataDir, ref: c.source_ref, conversationId: c.id });
    void agentRun(this.ctx, {
      kind: 'data', prompt, resume: c.session_id, limits: dataConfig(this.ctx).runs.assistant, tools: READ_ONLY_FLAGS, mcpConfig,
      onText: (t) => pub('stream', t),
    }).then((res) => {
      if (res.sessionId) db.updateConversation(c.id, { session_id: res.sessionId });
      const reply = res.text.trim() || `(no answer: ${res.error ?? 'unknown error'})`;
      db.addMessage(c.id, res.ok ? 'assistant' : 'system', res.ok ? reply : `${reply}\n\n— ${res.error}`, res.ok ? extractQuery(reply) : null);
    }).catch((e) => {
      db.addMessage(c.id, 'system', `Run failed: ${(e as Error).message}`);
    }).finally(() => {
      this.busy.delete(c.id);
      pub('stream_end');
      pub('conversation');
    });
  }
}
