// /api/data/* — registered from app.ts with one line. Every response is secret-free: passwords only travel inbound
// (create / update / test) and go straight to the Keychain.
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Ctx } from '../runs.ts';
import { DataAssistant } from './assistant.ts';
import { dataConfig } from './config.ts';
import { DataService, parseInput } from './service.ts';
import { DataError } from './types.ts';

export interface DataModule { svc: DataService; assistant: DataAssistant }

const pw = (b: unknown): string | null => {
  const v = (b as { password?: unknown })?.password;
  return typeof v === 'string' && v !== '' ? v : null;
};

export function registerData(app: FastifyInstance, ctx: Ctx): DataModule {
  const svc = new DataService(ctx);
  const assistant = new DataAssistant(ctx, svc);
  process.once('exit', () => svc.close()); // ssh tunnels must not outlive the server

  const handle = <T>(fn: (req: { params: Record<string, string>; query: Record<string, string>; body: unknown }) => Promise<T> | T) =>
    async (req: { params: unknown; query: unknown; body: unknown }, reply: FastifyReply) => {
      try {
        return await fn({ params: req.params as Record<string, string>, query: (req.query ?? {}) as Record<string, string>, body: req.body });
      } catch (e) {
        if (e instanceof DataError) return reply.code(e.status).send({ error: e.message, ...e.extra });
        ctx.log(`data api error: ${(e as Error).message}`);
        return reply.code(500).send({ error: (e as Error).message || 'internal error' });
      }
    };
  const intId = (v: string | undefined) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new DataError('bad id', 400);
    return n;
  };
  const body = (b: unknown) => (b ?? {}) as Record<string, unknown>;

  // ---- sources ----
  app.get('/api/data/sources', handle(() => ({ ...svc.listSources(), limits: svc.limits() })));
  app.post('/api/data/sources', handle(({ body: b }) => svc.create(parseInput(b), pw(b))));
  app.put('/api/data/sources/:id', handle(({ params, body: b }) => {
    const raw = (b as { password?: unknown })?.password;
    const password = (b as { clearPassword?: unknown })?.clearPassword === true ? '' : typeof raw === 'string' && raw !== '' ? raw : null;
    return svc.update(intId(params.id), parseInput(b), password);
  }));
  app.delete('/api/data/sources/:id', handle(async ({ params }) => { await svc.remove(intId(params.id)); return { ok: true }; }));
  app.post('/api/data/test', handle(({ body: b }) => {
    const id = body(b).id;
    return svc.test(parseInput(b), pw(b), id == null ? null : intId(String(id)));
  }));

  // Activity across sources (Data page): ?days=1..14, default 7.
  app.get('/api/data/activity', handle(({ query }) => {
    const days = Math.min(14, Math.max(1, Number(query.days) || 7));
    return svc.db.activity(new Date(Date.now() - days * 864e5).toISOString().slice(0, 13));
  }));

  app.get('/api/data/sources/:ref', handle(({ params }) => ({ ...svc.resolve(params.ref).view, limits: svc.limits(), agentRowCap: dataConfig(ctx).agentRowCap })));
  app.get('/api/data/sources/:ref/tables', handle(({ params, query }) => svc.tables(params.ref, query.fresh === '1')));
  app.get('/api/data/sources/:ref/columns', handle(({ params, query }) => svc.columns(params.ref, query.table)));
  app.post('/api/data/sources/:ref/check', handle(({ params, body: b }) => svc.guard(params.ref, String(body(b).query ?? ''))));
  app.post('/api/data/sources/:ref/query', handle(({ params, body: b }) => {
    const x = body(b);
    const conversationId = x.conversationId == null ? null : intId(String(x.conversationId));
    return svc.run(params.ref, { query: String(x.query ?? ''), conversationId, confirm: typeof x.confirm === 'string' ? x.confirm : null });
  }));
  app.get('/api/data/sources/:ref/history', handle(({ params }) => { svc.resolve(params.ref); return svc.db.history(params.ref); }));

  // ---- conversations ----
  const detail = (id: number) => ({ ...assistant.conversation(id), messages: svc.db.messages(id), busy: assistant.isBusy(id) });
  app.get('/api/data/sources/:ref/conversations', handle(({ params }) => { svc.resolve(params.ref); return svc.db.conversations(params.ref); }));
  app.post('/api/data/sources/:ref/conversations', handle(({ params }) => { svc.resolve(params.ref); return detail(svc.db.createConversation(params.ref).id); }));
  app.get('/api/data/sources/:ref/conversations/latest', handle(({ params }) => detail(assistant.latest(params.ref).id)));
  app.get('/api/data/conversations/:id', handle(({ params }) => detail(intId(params.id))));
  app.post('/api/data/conversations/:id/messages', handle(async ({ params, body: b }) => {
    await assistant.send(intId(params.id), String(body(b).text ?? ''));
    return { started: true };
  }));
  app.post('/api/data/conversations/:id/ask-results', handle(({ params, body: b }) => {
    const x = body(b);
    assistant.askAboutResults(intId(params.id), intId(String(x.historyId)), typeof x.question === 'string' ? x.question : null);
    return { started: true };
  }));

  // ---- Claude's MCP tools (server/data/mcp.ts): reads only, small cap, PII-masked ----
  app.get('/api/data/agent/:ref/columns', handle(async ({ params, query }) => ({ columns: await svc.columns(params.ref, query.table) })));
  app.post('/api/data/agent/:ref/query', handle(({ params, body: b }) => {
    const x = body(b);
    const conv = x.conversationId == null ? null : Number(x.conversationId);
    return svc.agentQuery(params.ref, String(x.query ?? ''), Number.isInteger(conv) ? conv : null);
  }));

  // ---- console sessions' data tools (server/sessions/mcp.ts): the source's env decides reads/writes, unmasked, 10 s ----
  app.post('/api/data/session/:ref/query', handle(({ params, body: b }) => svc.sessionQuery(params.ref, String(body(b).query ?? ''))));
  app.get('/api/data/session/:ref/indexes', handle(({ params, query }) => svc.indexes(params.ref, String(query.table ?? ''))));

  return { svc, assistant };
}
