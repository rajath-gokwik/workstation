import crypto from 'node:crypto';
import { apply as applySetup, checks as setupChecks, currentInput, type SetupInput } from './setup.ts';
import { channel, team, teamUi } from './team.ts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import fastifyStatic from '@fastify/static';
import { registerData } from './data/routes.ts';
import type { Engine } from './engine.ts';
import { bus } from './events.ts';
import { pageHtml } from './page.ts';
import { actionRunning, approveEdit, postedComment } from './commentEdit.ts';
import { issueFolder, listReports, REPORT_TYPES, reportPath, reveal } from './reports.ts';
import { joinFiles, ReportToolError, saveQuery, summarizeFile } from './reportTools.ts';
import { msg } from './messages.ts';
import { ApprovalError, approve, approveAll, finishApproval, plannedAction, readyInIncident } from './executor.ts';
import { agentRun, current, guardReason, policyBlock, startupPolicyCheck, type Ctx } from './runs.ts';
import { TransitionError, type IssueRow, type FeedSource as Source } from './store.ts';
import { SOURCES } from './watcher.ts';
import { readCodexUsage, type ClaudeUsage, type CodexUsage } from './usage.ts';
import { PRICES_AS_OF, readPlan, summarize, TranscriptUsage } from './usageDetails.ts';
import { registerFeedback } from './feedback/routes.ts';
import { Maintenance } from './maintenance.ts';
import { registerTerminals } from './terminals/routes.ts';
import { registerSessions } from './sessions/routes.ts';
import { parseTickets, PrsPage, type Ticket } from './prsPage.ts';
import { importJira, JiraImportError } from './jiraImport.ts';
import { boardPrompt } from './prompts.ts';
import { readWithRetry } from './prsPage.ts';
import { BOARD_FLAGS } from './toolPolicy.ts';
import type { Sessions } from './sessions/service.ts';
import { registerGuide } from './guide/routes.ts';
import { Machine } from './machine.ts';
import { terminalsConfig } from './terminals/service.ts';
import { ignoreIncident } from './incidents.ts';
import { Notes, NoteError } from './notes.ts';
import { registerAtlas } from './atlasRoutes.ts';
import { Brain } from './brain.ts';
import { Sleep } from './sleep.ts';
import { updates } from './updates.ts';
import { Knowledge } from './knowledge.ts';
import { Twin } from './twin.ts';
import { Ask } from './ask.ts';
import { passAlive, Pm, PmError } from './pm.ts';
import { homeRows, type HomeSession } from './home.ts';
import { parseReviews } from './sessions/review.ts';
import { parseTest } from './sessions/service.ts';

export interface AppDeps { ctx: Ctx; token: string; distDir: string | null; allowedHosts: string[] }

/** Slack ts → "21:03" IST (the time on the post). */
function istTime(ts: string): string {
  const d = new Date(Number(ts.split('.')[0]) * 1000);
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}

/**
 * Naming rule (DESIGN.md): the source's own identity first, never rewritten.
 * Jira → key + the ticket's summary as written. GitHub → "security-vulnerabilities#3909" + the issue's title as written.
 * FIRE / health → "FIRE 21:03" + merchant · what the post says.
 * Claude's one-liner is the subtitle (`ai_title`), never the title.
 */
export function issueName(i: IssueRow): { key: string; title: string } {
  if (i.source === 'jira') return { key: i.external_id, title: i.title };
  if (i.source === 'github') return { key: i.external_id.split('/')[1] ?? i.external_id, title: i.title };
  const key = `${channel(i.source).label.toUpperCase()} ${/^\d+\.\d+$/.test(i.external_id) ? istTime(i.external_id) : ''}`.trim();
  const merchant = i.merchant && !i.title.toLowerCase().includes(i.merchant.toLowerCase()) ? `${i.merchant} · ` : '';
  return { key, title: `${merchant}${i.title}` };
}

function issueSummary(ctx: Ctx, i: IssueRow) {
  const r = ctx.store.result(i);
  const name = issueName(i);
  return {
    id: i.id, ukey: i.ukey, source: i.source, external_id: i.external_id, url: i.url, merchant: i.merchant,
    key: name.key, title: name.title, ai_title: r?.title ?? null, is_alert: r?.is_alert ?? null, action_note: r?.action_note ?? null,
    created_at: i.created_at, seen_at: i.seen_at, updated_at: i.updated_at, state: i.state, state_note: i.state_note,
    summary: r?.summary ?? null, verdict: r?.verdict ?? null, signal_recovered: r?.signal_recovered ?? null,
    has_draft: !!r?.draft, recommended_action: r?.recommended_action ?? null,
    wrapup_status: i.wrapup_status, wrapup_error: i.wrapup_error, parent_id: i.parent_id,
  };
}

let codexCache: { at: number; v: CodexUsage | null } = { at: 0, v: null };

export function buildApp(deps: AppDeps, engine: Engine): FastifyInstance {
  const { ctx, token } = deps;
  const { store } = ctx;
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024, forceCloseConnections: true });
  // Assigned once Terminals are registered (below); routes only run after the app is ready.
  // eslint-disable-next-line prefer-const
  let sessions: Sessions;
  const tokenBuf = Buffer.from(token);

  const tokenOk = (given: string | undefined) => {
    if (!given) return false;
    const b = Buffer.from(given);
    return b.length === tokenBuf.length && crypto.timingSafeEqual(b, tokenBuf);
  };

  // Loopback Host only (blocks DNS rebinding), and the bearer token on every API call.
  app.addHook('onRequest', async (req, reply) => {
    const host = (req.headers.host ?? '').toLowerCase();
    if (!deps.allowedHosts.includes(host)) return reply.code(421).send({ error: 'bad host' });
    if (!req.url.startsWith('/api/')) return;
    const auth = req.headers.authorization;
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
    if (!tokenOk(bearer)) return reply.code(401).send({ error: 'unauthorized' });
  });

  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof ApprovalError) return reply.code(e.status).send({ error: e.message });
    if (e instanceof TransitionError) return reply.code(409).send({ error: e.message });
    throw e;
  };
  const idParam = (p: unknown) => {
    const n = Number((p as { id: string }).id);
    if (!Number.isInteger(n) || n <= 0) throw new ApprovalError('bad id', 400);
    return n;
  };

  app.get('/api/health', async () => ({ ok: true, policy: ctx.policy.status, watcher: engine.watcher.on, executorLive: ctx.config.executor.live }));

  app.get('/api/state', async () => {
    if (Date.now() - codexCache.at > 60_000) {
      try { codexCache = { at: Date.now(), v: readCodexUsage() }; } catch { codexCache = { at: Date.now(), v: null }; }
    }
    const u = store.getMeta<ClaudeUsage>('usage');
    const w = engine.watcher;
    return {
      watcher: { on: w.on, banner: w.banner, ticking: w.ticking, tickingSources: w.tickingSources, lastTickAt: w.lastTickAt, nextTickAt: w.nextTickAt, intervalMinutes: ctx.config.watcher.intervalMinutes },
      cursors: store.allCursors(),
      links: store.links().map((l) => ({ id: l.id, name: l.name, url: l.url, last_sync_at: l.last_sync_at, last_error: l.last_error, issues: store.issuesOfLink(l.id).length })),
      usage: {
        five_hour: u?.five_hour ? { utilization: current(u.five_hour) ?? 0, resetsAt: u.five_hour.resetsAt } : null,
        seven_day: u?.seven_day ? { utilization: current(u.seven_day) ?? 0, resetsAt: u.seven_day.resetsAt } : null,
        consoleSevenDayShare: store.consoleSevenDayShare(),
        codex: codexCache.v ? { usedPercent: codexCache.v.usedPercent, resetsAt: codexCache.v.resetsAt } : null,
      },
      policy: ctx.policy,
      executorLive: ctx.config.executor.live,
      awake: machine.awake,
      queueHeld: machine.level() !== 'green',
      lastRun: store.lastRun(),
      update: upd.state(),
      ...teamUi(),
    };
  });

  // System memory for the small meter under Usage (#3), from Machine's last sample.
  app.get('/api/resources', async () => ({ memUsedPct: machine.usedPct() }));

  app.get('/api/issues', async () => {
    return Promise.all(store.listIssues().map(async (i) => ({
      ...issueSummary(ctx, i),
      session: i.parent_id ? null : await sessions.brief('issue', i.id).catch(() => null),
      kwikscout: i.parent_id ? null : sessions.kwik(i.id),
    })));
  });

  // Approve all: every ready reply in the incident, in order, stopping at the first that doesn't finish.
  app.post('/api/issues/:id/approve-all', async (req, reply) => {
    try {
      const root = store.rootOf(idParam(req.params));
      if (!root) return reply.code(404).send({ error: 'not found' });
      return approveAll(ctx, root.id);
    } catch (e) { return fail(reply, e); }
  });

  app.get('/api/issues/:id', async (req, reply) => {
    try {
      const i = store.getIssue(idParam(req.params));
      if (!i) return reply.code(404).send({ error: 'not found' });
      const result = store.result(i);
      return {
        ...issueSummary(ctx, i), raw_excerpt: i.raw_excerpt, inv_version: i.inv_version,
        result, draft_text: i.draft_text,
        planned: plannedAction(i, result), messages: store.messages('issue', i.id), approvals: store.approvals(i.id),
        // The comment the console posted live (what "Edit posted comment" replaces), and whether an action is running.
        posted: ((p) => (p ? { approval_id: p.approvalId, target: p.target, text: p.text, posted_at: p.postedAt } : null))(postedComment(store, i.id)),
        action_running: actionRunning(store, i.id),
        files: listReports(issueFolder(ctx, i.id)),
        session: await sessions.brief('issue', store.rootOf(i.id)?.id ?? i.id).catch(() => null),
        // taken over by another session: its wrap-up goes there (name shown on the wrap-up line)
        handled_by: i.handled_by ? { id: i.handled_by, name: engine.wrapup.nameOf?.(i.handled_by) ?? null } : null,
        kwikscout: sessions.kwik(i.id),
        // Incident: a member's page shows its incident; the root lists its members with their own reply cards.
        members: i.parent_id ? [] : store.children(i.id).map((m) => {
          const mr = store.result(m);
          return {
            ...issueSummary(ctx, m), inv_version: m.inv_version, draft_text: m.draft_text, raw_excerpt: m.raw_excerpt,
            draft: mr?.draft ?? null, planned: plannedAction(m, mr), approvals: store.approvals(m.id).slice(-1),
          };
        }),
        ready_in_incident: readyInIncident(ctx, store.rootOf(i.id)?.id ?? i.id).map((x) => x.id),
      };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/watcher', async (req) => {
    const on = (req.body as { on?: unknown })?.on === true;
    engine.watcher.setOn(on);
    return { on: engine.watcher.on };
  });

  app.post('/api/policy/check', async (_req, reply) => {
    if (ctx.policy.status === 'checking') return reply.code(409).send({ error: 'a tool check is already running' });
    void startupPolicyCheck(ctx).catch((e) => ctx.log(`tool check error: ${(e as Error).message}`));
    return { started: true };
  });

  // After an interrupted execution: you checked Jira/Slack by hand and say what happened.
  app.post('/api/issues/:id/finish', async (req, reply) => {
    try {
      await finishApproval(ctx, idParam(req.params));
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/issues/:id/reconcile', async (req, reply) => {
    try {
      const id = idParam(req.params);
      const to = (req.body as { to?: unknown })?.to;
      if (to !== 'done' && to !== 'ready') return reply.code(400).send({ error: "to must be 'done' or 'ready'" });
      const i = store.getIssue(id);
      if (!i) return reply.code(404).send({ error: 'not found' });
      // partial too: the remaining step was done by hand in Jira (CHECKOUT-30657, 2 Dec).
      if (i.state !== 'needs_reconciliation' && !(i.state === 'partial' && to === 'done')) return reply.code(409).send({ error: `issue is ${i.state}` });
      store.transition(id, to, to === 'done' ? 'Marked done by you after checking by hand' : 'Sent back to ready after checking by hand');
      bus.publish({ type: 'issue', id });
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/issues/:id/wrapup', async (req, reply) => {
    try {
      const id = idParam(req.params);
      const i = store.getIssue(id);
      if (!i) return reply.code(404).send({ error: 'not found' });
      if (i.state !== 'done') return reply.code(409).send({ error: 'wrap-ups run only on done issues' });
      return await engine.wrapup.request(id, true);
    } catch (e) { return fail(reply, e); }
  });

  // Imported GitHub links (server/links.ts): preview what a pasted link matches, import the ticked issues, stop syncing.
  app.post('/api/links/preview', async (req, reply) => {
    const url = (req.body as { url?: unknown } | undefined)?.url;
    if (typeof url !== 'string' || !url.trim()) return reply.code(400).send({ error: msg('links.noUrl') });
    try { return await engine.watcher.links.preview(url); } catch (e) { return reply.code(400).send({ error: msg('links.readFailed', { error: (e as Error).message }) }); }
  });
  app.post('/api/links/import', async (req, reply) => {
    const b = (req.body ?? {}) as { url?: unknown; numbers?: unknown };
    if (typeof b.url !== 'string' || !b.url.trim()) return reply.code(400).send({ error: msg('links.noUrl') });
    if (!Array.isArray(b.numbers) || !b.numbers.every((n) => Number.isInteger(n) && n > 0)) return reply.code(400).send({ error: msg('links.noNumbers') });
    if (engine.watcher.ticking) return reply.code(409).send({ error: msg('watcher.checkRunning') });
    try {
      const r = await engine.watcher.links.import(b.url, b.numbers as number[]);
      engine.investigator.kick(); // the whole import queues; sessions start up to the parallel cap, the rest as they finish
      bus.publish({ type: 'status' });
      return { link_id: r.link.id, added: r.added.length };
    } catch (e) { return reply.code(400).send({ error: msg('links.readFailed', { error: (e as Error).message }) }); }
  });
  app.delete('/api/links/:id', async (req, reply) => {
    const id = idParam(req.params);
    if (!store.link(id)) return reply.code(404).send({ error: 'not found' });
    store.removeLink(id);
    bus.publish({ type: 'status' });
    return { ok: true };
  });

  // Refresh: one check now, of every source or only the ones picked ({sources: ['jira'|'health'|'fire', ...]}).
  app.post('/api/refresh', async (req, reply) => {
    if (engine.watcher.ticking) return reply.code(409).send({ error: 'a check is already running' });
    const raw = (req.body as { sources?: unknown } | undefined)?.sources;
    const isLink = (x: unknown) => typeof x === 'string' && /^link:\d+$/.test(x) && !!store.link(Number(x.slice(5)));
    if (raw !== undefined && (!Array.isArray(raw) || !raw.length || raw.some((x) => !SOURCES.includes(x as Source) && !isLink(x)))) {
      return reply.code(400).send({ error: msg('watcher.badSources') });
    }
    void engine.watcher.tick('refresh', raw as string[] | undefined);
    return { started: true };
  });

  app.post('/api/issues/:id/reinvestigate', async (req, reply) => {
    try {
      const id = idParam(req.params);
      const i = store.getIssue(id);
      if (!i) return reply.code(404).send({ error: 'not found' });
      if (['approved', 'needs_reconciliation'].includes(i.state)) return reply.code(409).send({ error: `can't re-investigate while ${i.state}` });
      // v3: the issue's session re-checks (cheap: its context is there); a new session starts when there is none.
      return { queued: true, result: await sessions.startIssue(id, {}) };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/issues/:id/not-ours', async (req, reply) => {
    try {
      // Ignore (#91): from any open state, queued ones too; its session stops; no wrap-up (IGNORED).
      const id = idParam(req.params);
      engine.investigator.drop(id);
      const t = terminals.rows().find((r) => r.owner_type === 'issue' && r.owner_id === id);
      ignoreIncident(store, id, t?.id ?? null);
      bus.publish({ type: 'issue', id });
      if (t) await terminals.stop(t.id).catch((e) => ctx.log(`ignore #${id}: session not stopped: ${(e as Error).message}`));
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  // Puts a Not ours issue back in the queue as New (sessions start up to the parallel cap).
  app.post('/api/issues/:id/put-back', async (req, reply) => {
    try {
      const id = idParam(req.params);
      store.transition(id, 'new', 'Put back by you');
      bus.publish({ type: 'issue', id });
      engine.investigator.enqueue([id], true);
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  app.put('/api/issues/:id/draft', async (req, reply) => {
    try {
      const id = idParam(req.params);
      const body = req.body as { text?: unknown; inv_version?: unknown };
      const i = store.getIssue(id);
      if (!i) return reply.code(404).send({ error: 'not found' });
      if (i.state !== 'ready') return reply.code(409).send({ error: `issue is ${i.state}` });
      if (body.inv_version !== i.inv_version) return reply.code(409).send({ error: 'the investigation changed — reload' });
      if (typeof body.text !== 'string' || !body.text.trim()) return reply.code(400).send({ error: 'empty text' });
      store.updateIssue(id, { draft_text: body.text.trim() });
      bus.publish({ type: 'issue', id });
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/issues/:id/approve', async (req, reply) => {
    try {
      const b = req.body as { action?: unknown; target?: unknown; text?: unknown; inv_version?: unknown; attachments?: unknown };
      return approve(ctx, idParam(req.params), {
        action: String(b?.action ?? ''), target: String(b?.target ?? ''), text: typeof b?.text === 'string' ? b.text : '',
        inv_version: Number(b?.inv_version),
        attachments: Array.isArray(b?.attachments) ? b.attachments.filter((n): n is string => typeof n === 'string') : [],
      });
    } catch (e) { return fail(reply, e); }
  });

  // Report files written by the issue's Ask chat. Served as downloads (PDF inline) in a sandbox: never run as a page.
  app.get('/api/issues/:id/files/:name', async (req, reply) => {
    try {
      const id = idParam(req.params);
      const name = String((req.params as { name?: string }).name ?? '');
      const p = reportPath(issueFolder(ctx, id), name);
      if (!p) return reply.code(404).send({ error: msg('files.notFound') });
      const ext = path.extname(name).toLowerCase();
      return reply
        .header('content-type', REPORT_TYPES[ext] ?? 'application/octet-stream')
        .header('content-disposition', `${ext === '.pdf' ? 'inline' : 'attachment'}; filename="${name.replace(/"/g, '')}"`)
        .header('content-security-policy', 'sandbox').header('x-content-type-options', 'nosniff').header('cache-control', 'no-store')
        .send(fs.readFileSync(p));
    } catch (e) { return fail(reply, e); }
  });

  // Working files Claude no longer needs (#15): remove one plain file from the issue's folder.
  app.delete('/api/issues/:id/files/:name', async (req, reply) => {
    try {
      const id = idParam(req.params);
      const p = reportPath(issueFolder(ctx, id), String((req.params as { name?: string }).name ?? ''));
      if (!p) return reply.code(404).send({ error: msg('files.notFound') });
      fs.unlinkSync(p);
      bus.publish({ type: 'issue', id });
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  app.post('/api/issues/:id/files/reveal', async (req, reply) => {
    try {
      const id = idParam(req.params);
      const dir = issueFolder(ctx, id);
      const name = (req.body as { name?: unknown })?.name;
      const p = typeof name === 'string' ? reportPath(dir, name) : (fs.existsSync(dir) ? dir : null);
      if (!p) return reply.code(404).send({ error: msg('files.notFound') });
      reveal(p);
      return { ok: true };
    } catch (e) { return fail(reply, e); }
  });

  // The issue Ask chat's report tools (via the oncall-reports MCP): query → CSV, join CSVs, summarize a CSV.
  app.post('/api/issues/:id/report-tools/:tool', async (req, reply) => {
    try {
      const id = idParam(req.params);
      if (!store.getIssue(id)) return reply.code(404).send({ error: msg('files.notFound') });
      const tool = String((req.params as { tool?: string }).tool);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const out = tool === 'save_query' ? await saveQuery(ctx, id, b) : tool === 'join_files' ? joinFiles(ctx, id, b) : tool === 'summarize_file' ? summarizeFile(ctx, id, b) : null;
      if (!out) return reply.code(404).send({ error: msg('files.notFound') });
      bus.publish({ type: 'issue', id }); // the Files list changes
      return out;
    } catch (e) {
      if (e instanceof ReportToolError) return reply.code(400).send({ error: e.message });
      return fail(reply, e);
    }
  });

  app.post('/api/issues/:id/edit-comment', async (req, reply) => {
    try {
      const b = req.body as { from?: unknown; text?: unknown };
      return approveEdit(ctx, idParam(req.params), { from: Number(b?.from), text: typeof b?.text === 'string' ? b.text : '' });
    } catch (e) { return fail(reply, e); }
  });

  const terminals = registerTerminals(app, ctx, deps); // Terminals (tmux + /ws/terminals)
  sessions = registerSessions(app, ctx, terminals, engine); // issue/task sessions (interactive Claude Code)
  const feedback = registerFeedback(app, ctx, terminals);
  sessions.fileFeedback = (owner, title, detail) => feedback.auto({
    kind: 'wrapup', note: title, error: title, entity: { type: owner.type, id: owner.id }, details: detail ? [detail] : [],
  }).row.id;
  // PRs & reviews page: my PRs (GitHub) and reviews (the open sprint's review column + what I add).
  const prsPage = new PrsPage(store, () => terminals.rows(), (t) => sessions.prsOf(t));
  sessions.reviewUrls = async () => prsPage.view().reviews.map((r) => r.prs.map((p) => p.url)).filter((g) => g.length);
  sessions.reviewTicket = (urls) => prsPage.view().reviews.find((r) => r.key && r.status === (team().jira.reviewStatus ?? 'Code Review') && r.prs.some((p) => urls.includes(p.url)))?.key ?? null;
  prsPage.readBoard = async (jql, fields) => {
    for (let i = 0; i < 60 && ctx.policy.status === 'checking'; i++) await new Promise((r) => setTimeout(r, 2000)); // startup check first
    const block = policyBlock(ctx) ?? guardReason(ctx);
    if (block) throw new Error(block);
    const once = async () => {
      let id: string | null = null;
      let out: Ticket[] | null = null;
      const res = await agentRun(ctx, {
        kind: 'collector', prompt: boardPrompt(team().jira.site, jql, fields), limits: ctx.config.runs.collector, tools: BOARD_FLAGS,
        onToolUse: (c) => { if (c.name.endsWith('searchJiraIssuesUsingJql')) id = c.id; },
        onToolResult: (tid, isError, content) => { if (tid === id && !isError) { try { out = parseTickets(content); } catch { /* unreadable */ } } },
      });
      return { out: out as Ticket[] | null, called: id != null, error: res.error };
    };
    return readWithRetry(once);
  };
  // Add one Jira ticket as an issue (server/jiraImport.ts); a ticket already here just opens.
  app.post('/api/issues/import-jira', async (req, reply) => {
    try {
      const r = await importJira((req.body as { key?: unknown } | undefined)?.key, store, (jql) => prsPage.readBoard!(jql));
      if (r.added) { bus.publish({ type: 'issue', id: r.id }); engine.investigator.enqueue([r.id], false); }
      return r;
    } catch (e) { return e instanceof JiraImportError ? reply.code(e.status).send({ error: e.message }) : Promise.reject(e); }
  });
  // PM #15: with the watcher off, the same 30-min read also closes issues whose tickets left the oncall filter.
  const jiraSync = () => (engine.watcher.on ? Promise.resolve(0) : engine.watcher.syncJiraStatuses((jql) => prsPage.readBoard!(jql, ['status', 'comment'])))
    .catch((e) => { ctx.log(`Jira status check failed: ${(e as Error).message}`); return 0; });
  const prsRead = () => prsPage.refresh().catch((e) => ctx.log(`PRs page read failed: ${(e as Error).message}`)).then(() => jiraSync());
  const prsTimer = setInterval(() => { void prsRead(); }, 30 * 60_000);
  if (deps.distDir) setTimeout(() => void jiraSync(), 60_000).unref?.(); // the first check soon after a restart
  prsTimer.unref?.();
  app.addHook('onClose', async () => clearInterval(prsTimer));
  app.get('/api/prs', async (req) => ({ ...prsPage.data((req.query as { refresh?: string }).refresh === '1'), reading: prsPage.reading, error: prsPage.error ? msg('prs.unreadable', { detail: prsPage.error }) : null }));
  app.post('/api/prs/add', async (req, reply) => {
    try { prsPage.add((req.body as { ref?: unknown } | undefined)?.ref); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    void prsRead();
    return { ok: true };
  });
  app.post('/api/prs/remove', async (req) => { prsPage.remove(String((req.body as { ref?: unknown } | undefined)?.ref ?? '')); return prsPage.view(); });
  app.post('/api/prs/link', async (req, reply) => {
    const b = (req.body ?? {}) as { key?: unknown; url?: unknown };
    try { prsPage.link(String(b.key ?? ''), String(b.url ?? '').trim()); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    void prsRead();
    return { ok: true };
  });
  const dataMod = registerData(app, ctx);
  registerGuide(app, ctx, engine, { terminals, feedback });

  // Holistic maintenance passes: when one is due, one line goes to the idle Maintainer (MAINTENANCE.md).
  const maintenance = new Maintenance(ctx, { console: path.resolve(import.meta.dirname, '..'), ...(ctx.config.team.dir ? { team: ctx.config.team.dir } : {}) }, ctx.config.maintenance);
  maintenance.maintainer = async () => {
    const v = (await terminals.list()).find((t) => t.pinned);
    return v && v.status !== 'stopped' ? { claude: v.claude ?? null, activityMs: (v.activity_at ?? 0) * 1000 } : null;
  };
  maintenance.send = (line) => terminals.sendToConsoleDev(line);
  app.get('/api/maintenance', async () => maintenance.status());
  app.post('/api/maintenance/run', async (_req, reply) => { try { await maintenance.runNow(); return { ok: true }; } catch (e) { return ownErr(reply, e); } });
  app.post('/api/maintenance/done', async () => maintenance.done());
  if (deps.distDir) maintenance.start();
  app.addHook('onClose', async () => maintenance.stop());

  const ownErr = (reply: FastifyReply, e: unknown) => {
    if (e instanceof NoteError || e instanceof PmError) return reply.code(e.status).send({ error: e.message });
    return reply.code(400).send({ error: (e as Error).message });
  };

  // Machine: memory pressure, heavy apps, leftovers and the freeze recorder (sampled every 30 s).
  const machine = new Machine(store.db, ctx.config.sessions.maxLive, ctx.log);
  const views = () => terminals.list();
  machine.sessionDirs = async () => (await views()).filter((t) => !t.pinned).map((t) => ({ id: t.id, name: t.name, cwd: t.cwd, live: t.status !== 'stopped' && t.status !== 'exited' && !t.done }));
  machine.liveCount = async () => (await views()).filter((t) => !t.pinned && t.status !== 'stopped' && t.claude != null).length;
  machine.onYellow = (left, stop) => sessions.relieve(left, stop);
  sessions.pressure = () => machine.level();
  sessions.killLeftover = (pid) => machine.kill(pid);
  if (deps.distDir) machine.start();

  // Updates from GitHub (sidebar › Update, UPDATE.md): the app's clone and the team plugin's.
  const upd = updates({ root: path.resolve(import.meta.dirname, '..'), dataDir: ctx.dataDir, teamDir: () => ctx.config.team.dir, log: ctx.log, onChange: () => bus.publish({ type: 'status' }), maintainer: (line) => terminals.sendToConsoleDev(line) });
  if (deps.distDir) upd.start();
  app.post('/api/update', async (_req, reply) => {
    try {
      const how = await upd.apply();
      return how === 'none' ? reply.code(409).send({ error: msg('update.upToDate') }) : { how };
    } catch (e) { return ownErr(reply, e); }
  });
  app.post('/api/update/accept', async () => { upd.accept(); return { ok: true }; });
  app.post('/api/update/discard', async () => { upd.discard(); return { ok: true }; });
  app.post('/api/update/review', async (req, reply) => {
    try { await upd.review(String((req.body as { branch?: unknown })?.branch ?? '')); return { ok: true }; } catch (e) { return ownErr(reply, e); }
  });
  app.addHook('onClose', async () => machine.stop());
  machine.repoRoots = terminalsConfig(ctx.config).repoRoots;
  app.get('/api/machine', async () => machine.status());
  // Usage panel (#133): plan + exact tokens from the local transcripts, priced at API list rates. Rescanned at most once a minute.
  const transcriptUsage = new TranscriptUsage();
  const rescan = () => { if (!transcriptUsage.busy && Date.now() - transcriptUsage.scannedAt > 60_000) void transcriptUsage.scan().catch((e) => ctx.log(`usage scan: ${(e as Error).message}`)); };
  if (deps.distDir) setTimeout(rescan, 30_000).unref();
  app.get('/api/usage/details', async () => {
    rescan();
    const names = new Map(terminals.rows().filter((r) => r.claude_session_id).map((r) => [r.claude_session_id!, r.name]));
    return {
      plan: readPlan(), pricesAsOf: PRICES_AS_OF, scanning: transcriptUsage.busy, scannedAt: transcriptUsage.scannedAt || null,
      summary: transcriptUsage.scannedAt ? summarize(transcriptUsage.messages(), names) : null,
    };
  });
  app.post('/api/machine/clean', async (req, reply) => { try { return { gb: await machine.clean(String((req.body as { key?: unknown })?.key ?? '')) }; } catch (e) { return ownErr(reply, e); } });
  // Setup (M3): checks, and identity / team plugin / folders into config — a dry run unless dryRun is false.
  app.get('/api/setup', async () => ({ checks: await setupChecks(ctx), input: currentInput(ctx) }));
  app.post('/api/setup', async (req) => {
    const b = req.body as { input: SetupInput; dryRun?: boolean };
    return applySetup(ctx, b.input, b.dryRun !== false);
  });
  app.post('/api/machine/awake', async (req, reply) => { try { return await machine.setAwake((req.body as { on?: unknown })?.on === true); } catch (e) { return ownErr(reply, e); } });
  app.post('/api/machine/quit', async (req, reply) => { try { await machine.quit(String((req.body as { name?: unknown })?.name ?? '')); return { ok: true }; } catch (e) { return ownErr(reply, e); } });
  app.post('/api/machine/kill', async (req, reply) => { try { await machine.kill(Number((req.body as { pid?: unknown })?.pid)); return { ok: true }; } catch (e) { return ownErr(reply, e); } });

  // Notes: .md files in notes.dir (a local git repo); sessions use the notes_* tools.
  const notes = new Notes(ctx.config.notes.dir, ctx.log);
  sessions.notes = notes;
  const brain = new Brain(store.db);
  sessions.brain = brain;
  // The Scribe: nightly, the day's transcripts → facts, topics and skill changes (Atlas).
  // Files a proposal may change: the team skills' top-level .md files and his personal layer.
  // The skills the Scribe may change (22 Dec): Personal (CLAUDE.md), writing, pages, and the team's oncall and dev skills.
  const personalSkills = ['writing', 'pages'].map((n) => path.join(os.homedir(), '.claude', 'skills', n));
  const skillFiles = () => [ctx.config.skillDir, ctx.config.devSkillDir, ...personalSkills].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.md')).map((f) => path.join(d, f)) : []))
    .concat(path.join(os.homedir(), '.claude', 'CLAUDE.md'));
  const sleep = new Sleep(ctx, store.db, brain, skillFiles);
  const knowledge = new Knowledge(store.db);
  // Twin: guesses his call on each new reply card (never posts); the card shows it.
  const twin = new Twin(ctx, store.db, () => team().writing?.reply ?? '');
  sessions.onDraft = (id, v, text) => { void twin.guess(id, v, text).then(() => bus.publish({ type: 'issue', id })).catch((e) => ctx.log(`twin: ${(e as Error).message}`)); };
  app.get('/api/issues/:id/trail', async (req) => ({ stops: sessions.trailOf(Number((req.params as { id: string }).id)) }));
  app.get('/api/issues/:id/twin', async (req) => {
    const id = Number((req.params as { id: string }).id), v = Number((req.query as { v?: string }).v);
    const g = twin.get(id, v);
    const i = g ? null : store.getIssue(id);
    if (i && i.state === 'ready' && i.inv_version === v && i.draft_text) sessions.onDraft(id, v, i.draft_text); // a card from before the twin
    return { guess: g };
  });
  // ⌘K: ask about the Workstation's state, or "remember …" → a change Atlas's autopilot applies at once (Undo on Atlas).
  const asker = new Ask(ctx, store.db, async () => ({
    issues: store.listIssues().filter((i) => i.state !== 'done').map((i) => ({ key: issueName(i).key, title: issueName(i).title, state: i.state, note: i.state_note, updated_at: i.updated_at, created_at: i.created_at })),
    sessions: (await terminals.list()).filter((t) => !t.done).map((t) => ({ name: t.name, status: t.status, claude: t.claude, activity_at: t.activity_at, gate: !!sessions.gateOf(t.id), prs: sessions.prsOf(terminals.row(t.id)!).map((p) => ({ url: p.url, state: p.state })) })),
  }), skillFiles);
  app.post('/api/ask', async (req, reply) => { try { return { answer: await asker.ask(String((req.body as { q?: unknown } | undefined)?.q ?? '')) }; } catch (e) { return reply.code(400).send({ error: (e as Error).message }); } });
  app.post('/api/remember', async (req, reply) => { try { const r = await asker.remember(String((req.body as { text?: unknown } | undefined)?.text ?? '')); await atlas.autopilot(); return r; } catch (e) { return reply.code(400).send({ error: (e as Error).message }); } });
  app.get('/api/brain', async (req) => brain.search(String((req.query as { q?: string }).q ?? '')));
  if (deps.distDir) sleep.start();
  app.post('/api/sleep/run', async (_req, reply) => { try { return { line: await sleep.run() }; } catch (e) { return reply.code(409).send({ error: (e as Error).message }); } });
  void notes.init().catch((e) => ctx.log(`notes: ${(e as Error).message}`));
  app.addHook('onClose', async () => notes.commit());
  app.get('/api/notes', async (req) => ({ notes: notes.list(String((req.query as { q?: unknown }).q ?? '')), dir: notes.dir }));
  app.get('/api/notes/:name', async (req, reply) => { try { return notes.read((req.params as { name: string }).name); } catch (e) { return ownErr(reply, e); } });
  app.post('/api/notes', async (req, reply) => { try { return notes.create(String((req.body as { text?: unknown })?.text ?? '')); } catch (e) { return ownErr(reply, e); } });
  app.put('/api/notes/:name', async (req, reply) => { try { return notes.save((req.params as { name: string }).name, (req.body as { text?: unknown })?.text); } catch (e) { return ownErr(reply, e); } });
  app.delete('/api/notes/:name', async (req, reply) => { try { notes.remove((req.params as { name: string }).name); return { ok: true }; } catch (e) { return ownErr(reply, e); } });
  app.post('/api/notes/:name/send', async (req, reply) => {
    try {
      const n = notes.read((req.params as { name: string }).name);
      const id = Number((req.body as { terminal?: unknown })?.terminal);
      if (!terminals.row(id)) return reply.code(404).send({ error: msg('terminal.notFound') });
      return { result: await terminals.send(id, n.text) };
    } catch (e) { return ownErr(reply, e); }
  });

  // PM agent: proposals in the Maintainer's queue; a pass runs as one session in the console repo.
  const pm = new Pm(store.db, ctx.dataDir, ctx.config.port, path.resolve(import.meta.dirname, '..'));
  sessions.pm = pm;
  pm.alive = (id) => passAlive(terminals.row(id));
  pm.startSession = async (prompt) => (await sessions.create({ name: `Walkthrough ${new Date().toISOString().slice(0, 10)}`, cwd: path.resolve(import.meta.dirname, '..'), description: prompt })).id;
  pm.sendToMaintainer = (line) => terminals.sendToConsoleDev(line);
  pm.feedback = () => feedback.list().filter((f) => f.status === 'open' || f.status === 'in_progress').map((f) => ({ id: f.id, note: f.note.slice(0, 500), status: f.status, kind: f.kind, occurrences: f.occurrences }));
  pm.sessions = () => {
    const out: Record<string, number> = {};
    for (const r of terminals.rows()) { const k = `${r.pinned ? 'maintainer' : r.owner_type === 'issue' ? 'issue' : r.review_json ? 'review' : 'task'}${r.done ? '_done' : ''}`; out[k] = (out[k] ?? 0) + 1; }
    return out;
  };
  maintenance.onDone = () => { pm.start().catch((e) => ctx.log(`walkthrough: ${(e as Error).message}`)); };
  app.post('/api/views', async (req) => { pm.recordView((req.body as { view?: unknown })?.view); return { ok: true }; });
  app.get('/api/pm', async () => ({ proposals: pm.list(), running: pm.running() }));
  // Atlas: the map of everything Workstation knows (Knowledge page), its session tools and the crew.
  const atlas = registerAtlas(app, { ctx, data: dataMod.svc, notes, brain, sessions, terminals, sleep, knowledge, feedback, pm, watch: !!deps.distDir });
  app.post('/api/pm/start', async (_req, reply) => { try { return { terminal: await pm.start() }; } catch (e) { return ownErr(reply, e); } });
  app.post('/api/pm/:id/:decision', async (req, reply) => {
    const p = req.params as { id: string; decision: string };
    if (p.decision !== 'accept' && p.decision !== 'reject') return reply.code(404).send({ error: 'not found' });
    try { await pm.decide(Number(p.id), p.decision === 'accept'); return { ok: true }; } catch (e) { return ownErr(reply, e); }
  });

  // Home: only what needs you now.
  app.get('/api/home', async () => {
    const all = await terminals.list();
    const sess: HomeSession[] = all.map((t) => {
      const r = terminals.row(t.id)!;
      return {
        id: t.id, name: t.name, href: t.pinned ? '#/dev' : t.owner_type === 'issue' && t.owner_id ? `#/issues/${t.owner_id}` : `#/${t.review_json ? 'reviews' : 'sessions'}/${t.id}`,
        pinned: !!t.pinned, owner_issue: t.owner_type === 'issue' ? t.owner_id : null, done: !!t.done, status: t.status, claude: t.claude,
        activity_at: t.activity_at, turn_at: sessions.turnAt(t.id), updated_at: r.updated_at, gate: sessions.gateOf(t.id), prs: sessions.prsOf(r), test: parseTest(r.test_json), reviews: parseReviews(r.review_json),
      };
    });
    const issues = await Promise.all(store.listIssues().map(async (i) => ({
      id: i.id, root: i.parent_id ?? i.id, key: issueName(i).key, title: issueName(i).title, state: i.state, state_note: i.state_note, updated_at: i.updated_at, since: i.created_at ?? i.seen_at,
      session: i.parent_id ? null : await sessions.brief('issue', i.id).catch(() => null),
    })));
    const m = await machine.status().catch(() => null);
    // Reviews come from the PRs page's snapshot (a read starts in the background when it's old): one row per review not started.
    const prs = prsPage.data();
    const rows = homeRows({
      issues, sessions: sess, machine: m ? { flags: m.flags } : null,
      reviewRequests: prs.reviews.filter((r) => !r.session && r.prs.length).map((r) => ({ url: r.prs[0].url, title: r.key ? `${r.key}: ${r.title}` : r.title, updated_at: prs.read_at ?? '' })),
    });
    const prev = store.getMeta<{ count: number; cleared_at: string | null }>('home') ?? { count: 0, cleared_at: null };
    const cleared_at = rows.length === 0 && prev.count > 0 ? new Date().toISOString() : prev.cleared_at;
    if (prev.count !== rows.length || cleared_at !== prev.cleared_at) store.setMeta('home', { count: rows.length, cleared_at });
    return { rows, cleared_at };
  });

  // Production UI: built files, with the token injected into the page.
  if (deps.distDir && fs.existsSync(path.join(deps.distDir, 'index.html'))) {
    const html = pageHtml(deps.distDir, token);
    app.register(fastifyStatic, { root: path.join(deps.distDir, 'assets'), prefix: '/assets/' });
    const page = async (_req: unknown, reply: FastifyReply) => reply.header('cache-control', 'no-store').type('text/html').send(html());
    app.get('/', page);
    // What makes it installable as an app (manifest, icons, the no-op service worker): public, like the page itself.
    for (const [file, type] of [['manifest.webmanifest', 'application/manifest+json'], ['sw.js', 'text/javascript'], ['icon.svg', 'image/svg+xml'], ['icon-192.png', 'image/png'], ['icon-512.png', 'image/png']]) {
      app.get(`/${file}`, async (_req, reply) => reply.header('cache-control', 'no-cache').type(type).send(fs.readFileSync(path.join(deps.distDir!, file))));
    }
    app.setNotFoundHandler((req, reply) => (req.url.startsWith('/api/') ? reply.code(404).send({ error: 'not found' }) : page(req, reply)));
  }

  return app;
}
