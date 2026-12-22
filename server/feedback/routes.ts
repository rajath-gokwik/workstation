// Feedback routes, the server-log ring buffer and the auto-report observers. Registered from app.ts with one line.
import type { FastifyInstance, FastifyReply } from 'fastify';
import { bus, type BusEvent } from '../events.ts';
import type { Ctx } from '../runs.ts';
import type { IssueRow } from '../store.ts';
import type { Terminals } from '../terminals/service.ts';
import { TerminalError } from '../terminals/tmux.ts';
import { msg } from '../messages.ts';
import { appVersion, dbContextSource, Feedback, FeedbackError, LogRing, NOTE_MAX, noteTitle } from './service.ts';

/** Watches for things that went wrong by themselves and files them (deduped by Feedback.auto). */
export function installAutoReports(ctx: Ctx, feedback: Feedback, startedAt = new Date(Date.now() - process.uptime() * 1000)): { stop: () => void; scan: () => void } {
  const { store } = ctx;
  const file = (a: Parameters<Feedback['auto']>[0]) => {
    try {
      const { row, created } = feedback.auto(a);
      if (created) ctx.log(`feedback #${row.id} filed automatically: ${noteTitle(row.note)}`);
    } catch (e) { console.error(`auto feedback failed: ${(e as Error).message}`); }
  };

  // Crash-restart: runs the startup recovery found still "running" from an instance that died without closing them.
  const crashed = store.db.prepare("SELECT kind, owner_type, owner_id FROM runs WHERE status = 'interrupted' AND ended_at >= ?")
    .all(startedAt.toISOString()) as { kind: string; owner_type: string | null; owner_id: number | null }[];
  if (crashed.length) {
    file({ kind: 'crash_restart', note: `The server restarted without closing ${crashed.length} run(s) (${[...new Set(crashed.map((c) => c.kind))].join(', ')})`,
      error: 'server stopped with runs in flight', details: crashed.map((c) => `${c.kind}${c.owner_type ? ` · ${c.owner_type} ${c.owner_id}` : ''}`) });
  }

  // Failed runs (error / timeout) that end from now on. Everything ≤ cursor is handled; `handled` holds ended
  // runs above it (an older run still going keeps the cursor from moving past it).
  type RunLite = { id: number; kind: string; status: string; owner_type: string | null; owner_id: number | null; error: string | null };
  let cursor = (store.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM runs').get() as { m: number }).m;
  const handled = new Set<number>();
  const failedBefore = (r: RunLite) => {
    const prev = store.db.prepare("SELECT status FROM runs WHERE kind = ? AND id < ? AND status NOT IN ('running', 'interrupted') ORDER BY id DESC LIMIT 1").get(r.kind, r.id) as { status: string } | undefined;
    return prev?.status === 'error' || prev?.status === 'timeout';
  };
  const scanRuns = () => {
    const rows = store.db.prepare("SELECT id, kind, status, owner_type, owner_id, error FROM runs WHERE id > ? AND status != 'running' ORDER BY id")
      .all(cursor) as RunLite[];
    for (const r of rows) {
      if (handled.has(r.id)) continue;
      handled.add(r.id);
      if (r.status !== 'error' && r.status !== 'timeout') continue;
      // An executor step that fails runs again (and a timed-out one usually lands on the retry: #76 #79 ended "Posted and
      // verified"). Only an approval that ends not done is worth a report — filed from afterTransition below.
      if (r.kind === 'executor') continue;
      // Collector and check runs go again on the next pass and ~1% fail once (#125 #126): report two failures in a row.
      if ((r.kind === 'collector' || r.kind === 'check') && !failedBefore(r)) continue;
      const entity = r.owner_type && r.owner_id ? { type: r.owner_type, id: r.owner_id } : null;
      file({ kind: 'run_failed', entity, error: r.error ?? r.status, note: `${r.kind} run ${r.status === 'timeout' ? 'timed out' : 'failed'}${entity ? ` on ${entity.type} ${entity.id}` : ''}: ${r.error ?? r.status}` });
    }
    const oldestRunning = (store.db.prepare("SELECT MIN(id) AS m FROM runs WHERE id > ? AND status = 'running'").get(cursor) as { m: number | null }).m;
    const next = oldestRunning != null ? oldestRunning - 1 : Math.max(cursor, ...rows.map((r) => r.id));
    if (next > cursor) { for (const id of handled) if (id <= next) handled.delete(id); cursor = next; }
  };

  // Tool policy failures (one per check).
  let lastPolicyAt: string | null = ctx.policy.status === 'failed' ? ctx.policy.checkedAt : null;
  const checkPolicy = () => {
    if (ctx.policy.status !== 'failed' || ctx.policy.checkedAt === lastPolicyAt) return;
    lastPolicyAt = ctx.policy.checkedAt;
    file({ kind: 'policy_failed', error: ctx.policy.reason, note: `Tool policy check failed: ${ctx.policy.reason ?? 'unknown reason'}`, details: ctx.policy.violations.map((v) => `violation: ${v}`) });
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const onEvent = (e: BusEvent) => {
    if (e.type !== 'status' || timer) return;
    timer = setTimeout(() => { timer = null; try { scanRuns(); checkPolicy(); } catch (err) { console.error(`auto feedback scan: ${(err as Error).message}`); } }, 300);
  };
  bus.on('event', onEvent);

  // Unparseable investigation output: the investigator moves the issue to `failed` with this note.
  const prev = store.afterTransition;
  store.afterTransition = (row: IssueRow, from) => {
    prev?.(row, from);
    const postFailed = (row.state === 'partial' || row.state === 'needs_reconciliation') && from === 'approved'
      || (row.state === 'ready' && from === 'approved' && /^Executor failed/.test(row.state_note ?? ''));
    if (postFailed) {
      file({ kind: 'run_failed', entity: { type: 'issue', id: row.id }, error: row.state_note, note: `Approved reply on issue ${row.id} ended ${row.state}: ${row.state_note ?? ''}`.slice(0, 300) });
    }
  };

  return {
    stop: () => { bus.off('event', onEvent); if (timer) clearTimeout(timer); store.afterTransition = prev; },
    scan: () => { scanRuns(); checkPolicy(); },
  };
}

export function registerFeedback(app: FastifyInstance, ctx: Ctx, terminals: Terminals): Feedback {
  // Keep the last 200 server log lines for reports. Every module logs through ctx.log, so wrapping it is enough.
  const ring = new LogRing(200);
  const log = ctx.log;
  ctx.log = (m: string) => { ring.push(`${new Date().toISOString()} ${m}`); log(m); };

  let version: string | null = null;
  const feedback = new Feedback(ctx.store.db, ctx.dataDir, ring, dbContextSource(ctx.store.db), () => (version ??= appVersion()));
  const auto = installAutoReports(ctx, feedback);
  app.addHook('onClose', async () => auto.stop());

  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof FeedbackError || e instanceof TerminalError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };
  const idOf = (p: unknown) => {
    const n = Number((p as { id: string }).id);
    if (!Number.isInteger(n) || n <= 0) throw new FeedbackError('bad id');
    return n;
  };

  app.get('/api/feedback', async () => ({ items: feedback.list(), open: feedback.openCount() }));
  app.get('/api/feedback/:id', async (req, reply) => {
    try {
      const id = idOf(req.params);
      const row = feedback.get(id);
      if (!row) return reply.code(404).send({ error: 'not found' });
      return { ...row, file_path: feedback.fileFor(id), context: feedback.file(id) };
    } catch (e) { return fail(reply, e); }
  });
  app.post('/api/feedback', async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { note?: unknown; route?: unknown; console_errors?: unknown };
      const row = feedback.report({ note: b.note, route: b.route, consoleErrors: b.console_errors });
      ctx.log(`feedback #${row.id} reported${row.shortened ? ' (note shortened)' : ''}`);
      return row.shortened ? { ...row, notice: msg('feedback.noteShortened', { max: NOTE_MAX }) } : row;
    } catch (e) { return fail(reply, e); }
  });
  // Used by the UI (won't fix / reopen) and by scripts/feedback.sh (fixed <sha>).
  app.post('/api/feedback/:id/status', async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { status?: unknown; fix_sha?: unknown };
      const row = feedback.setStatus(idOf(req.params), b.status, b.fix_sha);
      ctx.log(`feedback #${row.id} → ${row.status}${row.fix_sha ? ` (${row.fix_sha})` : ''}`);
      return row;
    } catch (e) { return fail(reply, e); }
  });
  app.post('/api/feedback/fix', async (req, reply) => {
    try {
      const ids = feedback.forFix((req.body as { ids?: unknown })?.ids);
      await terminals.sendToConsoleDev(feedback.fixPrompt(ids));
      feedback.markInProgress(ids);
      ctx.log(`feedback ${ids.map((i) => `#${i}`).join(', ')} sent to the Maintainer terminal`);
      return { ok: true, ids };
    } catch (e) { return fail(reply, e); }
  });

  return feedback;
}
