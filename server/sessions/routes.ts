// HTTP routes for sessions (issue sessions and the Sessions page): page view, send, interrupt, answer the gate, plus
// the two loopback endpoints the session hook and the oncall-console MCP call. Registered from app.ts.
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Engine } from '../engine.ts';
import type { Ctx } from '../runs.ts';
import type { Terminals } from '../terminals/service.ts';
import { TerminalError } from '../terminals/tmux.ts';
import { bus } from '../events.ts';
import { Sessions } from './service.ts';
import { toolsFor } from './mcp.ts';
import { msg } from '../messages.ts';

export function registerSessions(app: FastifyInstance, ctx: Ctx, terminals: Terminals, engine: Engine): Sessions {
  const sessions = new Sessions(ctx, terminals);

  // Wiring: queued investigations, wrap-ups and the watcher's parallel cap all go through sessions.
  // Queued a while ago: it may have closed since (Jira, Ignore); then it just leaves the queue.
  engine.investigator.starter = async (id, auto) => (auto && ctx.store.getIssue(id)?.state !== 'new' ? 'sent' : sessions.startIssue(id, { auto }));
  sessions.kickQueue = () => engine.investigator.kick();
  engine.investigator.refill = () => ctx.store.queuedIssues(ctx.config.watcher.maxNewInvestigationsPerTick).map((i) => i.id);
  engine.watcher.onReopened = (r) => {
    const i = ctx.store.getIssue(r.issueId);
    if (!i || i.state !== 'done') return;
    ctx.store.transition(i.id, 'investigating', `Reopened in Jira (${r.status})`);
    const line = msg('issue.reopened', { key: r.key, status: r.status });
    void sessions.startIssue(i.id, { followUp: line })
      .then(() => ctx.log(`issue #${i.id}: ${r.key} reopened in Jira (${r.status}); its session re-checks`))
      .catch((e) => ctx.log(`issue #${i.id}: reopen didn't reach its session: ${(e as Error).message}`));
  };
  engine.watcher.onActivity = (a) => {
    const i = ctx.store.getIssue(a.issueId);
    const who = a.comment.author ?? 'someone';
    const what = `${a.key}${i?.parent_id ? ` (incident member #${i.id})` : ''}: ${who} commented at ${a.comment.created}:\n${a.comment.text}`;
    void sessions.notifyActivity(a.issueId, what).then((sent) => ctx.log(`issue #${a.issueId}: ${who}'s new comment on ${a.key} ${sent ? 'sent to its session' : 'noted (no session yet)'}`))
      .catch((e) => ctx.log(`issue #${a.issueId}: activity notice failed: ${(e as Error).message}`));
  };
  engine.watcher.sessionStartedAt = (id) => sessions.issueRow(id)?.created_at ?? null;
  engine.watcher.onStaleWait = (id) => {
    void sessions.startIssue(id, { auto: true, followUp: msg('issue.staleWait') })
      .then((r) => ctx.log(`issue #${id}: waiting with no real blocker — ${r === 'busy' ? 'sessions busy, next refresh' : 'its session re-checks'}`))
      .catch((e) => ctx.log(`issue #${id}: stale-wait re-check failed: ${(e as Error).message}`));
  };
  engine.watcher.onLeftWithCard = async (id) => {
    const i = ctx.store.getIssue(id);
    if (!i) return true;
    const r = await sessions.startIssue(id, { auto: true, followUp: msg('issue.leftWithCard', { key: i.external_id }) });
    ctx.log(`issue #${id}: ${i.external_id} left the filter with an unposted card — ${r === 'busy' ? 'sessions busy, next refresh' : 'its session decides'}`);
    return r !== 'busy';
  };
  engine.watcher.onJoined = (root, member) => { void sessions.notifyJoined(root, member).catch((e) => ctx.log(`incident #${root}: join notice failed: ${(e as Error).message}`)); };
  // The watcher picks up new PRs in the review queue (only while it is on, not on a manual Refresh).
  engine.watcher.onTick = () => {
    if (!engine.watcher.on) return;
    void sessions.pickupReviews().then((u) => { if (u.length) ctx.log(`reviews picked up: ${u.join(', ')}`); })
      .catch((e) => ctx.log(`review pickup: ${(e as Error).message}`));
  };
  engine.wrapup.inSession = (id, how) => (sessions.issueRow(id) ? sessions.wrapupInSession(id, how) : Promise.resolve(false));
  engine.wrapup.inHandler = (terminalId, issues, how) => sessions.wrapupInHandler(terminalId, issues, how);
  engine.wrapup.nameOf = (terminalId) => terminals.row(terminalId)?.slug ?? null;

  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof TerminalError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };
  const num = (v: unknown) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new TerminalError('bad id');
    return n;
  };
  const route = (fn: (req: { params: unknown; body: unknown; query: unknown }) => Promise<unknown>) =>
    async (req: { params: unknown; body: unknown; query: unknown }, reply: FastifyReply) => { try { return await fn(req); } catch (e) { return fail(reply, e); } };
  const P = (req: { params: unknown }) => req.params as Record<string, string>;

  // From scripts/session-hook.mjs (bearer token, loopback). Never fails loudly: hooks are fire and forget.
  app.post('/api/sessions/hook', async (req) => { sessions.onHook((req.body ?? {}) as Record<string, unknown>); return { ok: true }; });

  // From the oncall-console MCP inside a session: the tool list as the running server's code has it, so a long-lived
  // session picks up tools added since it started (the MCP process announces the change with tools/list_changed).
  app.get('/api/sessions/mcp-tools/:type/:id', route(async (req) => {
    const p = P(req);
    if (p.type !== 'issue' && p.type !== 'session') throw new TerminalError('bad owner', 404);
    return { tools: toolsFor({ type: p.type, id: num(p.id) }, p.type === 'session' && !!sessions.pm?.isPm(num(p.id))) };
  }));

  // From the oncall-console MCP inside a session.
  app.post('/api/sessions/mcp/:type/:id/:tool', route(async (req) => {
    const p = P(req);
    if (p.type !== 'issue' && p.type !== 'session') throw new TerminalError('bad owner', 404);
    const out = await sessions.mcp({ type: p.type, id: num(p.id) }, p.tool, (req.body ?? {}) as Record<string, unknown>);
    return typeof out === 'string' ? { message: out } : out;
  }));

  // New session: name, folder, command, optional description (→ work prompt + PR tracking).
  app.post('/api/sessions', route(async (req) => {
    const b = (req.body ?? {}) as { name?: unknown; cwd?: unknown; command?: unknown; description?: unknown };
    return sessions.create({ name: b.name, cwd: b.cwd, command: b.command, description: b.description });
  }));
  app.post('/api/sessions/quick', route(async (req) => sessions.quick((req.body as { text?: unknown } | undefined)?.text)));
  app.post('/api/sessions/:id/finish', route(async (req) => { await sessions.finish(num(P(req).id)); return { ok: true }; }));
  app.post('/api/sessions/:id/ticket', route(async (req) => { sessions.setTicket(num(P(req).id), (req.body as { key?: unknown } | undefined)?.key); return { ok: true }; }));
  app.post('/api/sessions/:id/star', route(async (req) => { sessions.star(num(P(req).id), (req.body as { on?: unknown } | undefined)?.on === true); return { ok: true }; }));
  app.post('/api/sessions/:id/used', route(async (req) => { sessions.markOpened(num(P(req).id)); return { ok: true }; }));

  app.post('/api/sessions/:id/test', route(async (req) => { await sessions.startTest(num(P(req).id)); return { ok: true }; }));
  app.post('/api/sessions/:id/test/attach', route(async (req) => { await sessions.attachTest(num(P(req).id)); return { ok: true }; }));
  app.post('/api/sessions/:id/test/open', route(async (req) => {
    const which = (req.body as { which?: unknown })?.which;
    if (which !== 'report' && which !== 'gif') throw new TerminalError(msg('session.testFileMissing'), 404);
    sessions.openTestFile(num(P(req).id), which);
    return { ok: true };
  }));
  app.post('/api/sessions/:id/stage/open', route(async (req) => { sessions.openStageShots(num(P(req).id), (req.body as { stage?: unknown } | undefined)?.stage); return { ok: true }; }));
  app.post('/api/prs/review', route(async (req) => sessions.startReview((req.body as { url?: unknown; urls?: unknown })?.urls ?? (req.body as { url?: unknown })?.url)));
  app.post('/api/sessions/:id/review/post', route(async (req) => sessions.postReview(num(P(req).id), (req.body ?? {}) as Record<string, unknown>)));
  app.get('/api/sessions/:id/diff', route(async (req) => ({ repos: await sessions.diff(num(P(req).id)) })));
  app.get('/api/sessions/:id', route(async (req) => sessions.view(num(P(req).id))));
  // Esc / a denied prompt fire no hook: tell the page again once the screen has changed.
  const settle = (id: number) => { for (const ms of [700, 2000]) setTimeout(() => bus.publish({ type: 'session', terminal: id }), ms).unref?.(); };
  app.post('/api/sessions/:id/choose', route(async (req) => { const id = num(P(req).id); const picks = (req.body as { picks?: unknown })?.picks; await terminals.answerQuestion(id, Array.isArray(picks) ? picks.map(Number) : []); settle(id); return { ok: true }; }));
  app.post('/api/sessions/:id/answer', route(async (req) => { const id = num(P(req).id); await terminals.answerPrompt(id, (req.body as { allow?: unknown })?.allow === true); settle(id); return { ok: true }; }));
  // `open`: the page was opened and the session is stopped (21 Dec). Held at red memory and while a PM pass
  // looks at pages in Chrome (#96), so opening never wakes sessions the Mac can't hold.
  app.post('/api/sessions/:id/resume', route(async (req) => {
    if ((req.body as { open?: unknown } | undefined)?.open === true && (sessions.pm?.running() != null || sessions.pressure() === 'red')) return { result: 'held' };
    return { result: await terminals.ensureRunning(num(P(req).id)) };
  }));
  // Restart = fresh conversation with a handoff; runs in the background (the handoff can take a few minutes).
  app.post('/api/sessions/:id/fresh-start', route(async (req) => {
    const id = num(P(req).id);
    if (sessions.isFreshStarting(id)) throw new TerminalError(msg('session.freshRunning'), 409);
    void sessions.freshStart(id).catch((e) => ctx.log(`fresh start ${id}: ${(e as Error).message}`));
    return { ok: true };
  }));

  // Issues: start/resume the session; Ask types into it.
  app.post('/api/issues/:id/session', route(async (req) => {
    const id = num(P(req).id);
    const r = await sessions.startIssue(id, {});
    return { result: r, terminal: sessions.issueRow(id)?.id ?? null };
  }));

  app.addHook('onReady', async () => {
    sessions.start();
    // After a reboot: bring back every session that was running (Claude resumes its conversation).
    void terminals.restoreAll(ctx.config.sessions.maxLive).then((n) => { if (n) ctx.log(`restored ${n} session(s) after a restart`); }).catch((e) => ctx.log(`restore: ${(e as Error).message}`));
  });
  app.addHook('onClose', async () => sessions.stop());
  return sessions;
}
