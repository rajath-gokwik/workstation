import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { liveRunCount } from '../claude.ts';
import type { Engine } from '../engine.ts';
import { MESSAGES } from '../messages.ts';
import { ROOT } from '../paths.ts';
import { current, type Ctx } from '../runs.ts';
import type { ClaudeUsage } from '../usage.ts';
import { loadGuide } from './content.ts';
import { gitVersion, stateGraph } from './generators.ts';
import { guideStatuses, registerGuideStatus } from './registry.ts';
import type { Feedback } from '../feedback/service.ts';
import type { Terminals } from '../terminals/service.ts';

/** Files the Guide may show: source and docs only (never data/, node_modules, .git, secrets). */
const VIEWABLE = /^(server|web\/src|guide|scripts|tests|design)\/[\w./-]+\.(ts|tsx|js|json|md|sh|css|html)$|^[\w.-]+\.(md|json|ts)$/;

export function viewablePath(p: unknown): string | null {
  if (typeof p !== 'string' || p.includes('..') || p.startsWith('/') || !VIEWABLE.test(p)) return null;
  if (/(^|\/)(data|node_modules|\.git)(\/|$)|\.env|token|ca\.pem|package-lock\.json/.test(p)) return null;
  const abs = path.resolve(ROOT, p);
  if (!abs.startsWith(ROOT + path.sep)) return null;
  if (!fs.existsSync(abs) && !isLink(abs)) return abs; // not in this build: the route answers 404
  // No symlinks (Guide links never need them), and the real path — every directory resolved — must stay in the repo.
  if (isLink(abs)) return null;
  try {
    const realRoot = fs.realpathSync(ROOT);
    const real = fs.realpathSync(abs);
    return real.startsWith(realRoot + path.sep) ? real : null;
  } catch { return null; }
}

function isLink(p: string): boolean {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function connectorsFromToolList(dataDir: string): Record<string, number> | null {
  try {
    const tools = JSON.parse(fs.readFileSync(path.join(dataDir, 'tool-list.json'), 'utf8')) as string[];
    const count = (re: RegExp) => tools.filter((t) => re.test(t)).length;
    return { kwikscout: count(/^mcp__plugin_kwikscout_/), slack: count(/^mcp__claude_ai_Slack__/), atlassian: count(/^mcp__claude_ai_Atlassian__/), total: tools.length };
  } catch { return null; }
}

const STARTED = Date.now();

/** Guide API: content (markdown + flows), the generated states diagram, live status, source viewer. */
export function registerGuide(app: FastifyInstance, ctx: Ctx, engine: Engine, parts: { terminals?: Terminals; feedback?: Feedback } = {}): void {
  const { terminals, feedback } = parts;
  if (terminals) registerGuideStatus('terminals', () => {
    const n = terminals.rows().length;
    return { label: 'Sessions', ok: true, detail: `${n} session${n === 1 ? '' : 's'}`, values: { count: n } };
  });
  if (feedback) registerGuideStatus('feedback', () => {
    const open = feedback.openCount();
    return { label: 'Feedback', ok: open === 0 ? true : null, detail: open ? `${open} open` : 'nothing open', values: { open } };
  });
  registerGuideStatus('data', () => {
    try {
      const n = (ctx.store.db.prepare('SELECT COUNT(*) AS n FROM data_sources').get() as { n: number }).n;
      return { label: 'Data sources', ok: true, detail: `${n} personal source${n === 1 ? '' : 's'}`, values: { personal: n } };
    } catch { return { label: 'Data sources', ok: null, detail: 'not set up' }; }
  });
  app.get('/api/guide/content', async () => ({ ...loadGuide(), messages: MESSAGES }));
  app.get('/api/guide/states', async () => stateGraph());

  app.get('/api/guide/live', async () => {
    const u = ctx.store.getMeta<ClaudeUsage>('usage');
    const w = engine.watcher;
    const lastErrors = ctx.store.db.prepare("SELECT id, kind, status, error, ended_at FROM runs WHERE status IN ('error','timeout') ORDER BY id DESC LIMIT 5").all();
    const running = ctx.store.db.prepare("SELECT kind, COUNT(*) AS n FROM runs WHERE status = 'running' AND instance_id = ? GROUP BY kind").all(ctx.instanceId);
    return {
      version: gitVersion(ROOT), uptimeSec: Math.round((Date.now() - STARTED) / 1000), node: process.version,
      policy: ctx.policy, executorLive: ctx.config.executor.live,
      watcher: { on: w.on, banner: w.banner, ticking: w.ticking, lastTickAt: w.lastTickAt, nextTickAt: w.nextTickAt },
      usage: { fiveHour: current(u?.five_hour), sevenDay: current(u?.seven_day), consoleShare: ctx.store.consoleSevenDayShare() },
      runs: { live: liveRunCount(), byKind: running },
      // The system map reads this; dropping it (1 Dec, 91c2cbf) crashed the whole app on Guide (5 Dec).
      investigating: (ctx.store.db.prepare("SELECT id FROM issues WHERE state = 'investigating'").all() as { id: number }[]).map((r) => r.id),
      connectors: connectorsFromToolList(ctx.dataDir), statuses: guideStatuses(), lastErrors,
    };
  });

  app.get('/api/guide/source', async (req, reply) => {
    const p = (req.query as { path?: unknown }).path;
    const abs = viewablePath(p);
    if (!abs) return reply.code(400).send({ error: MESSAGES['guide.sourceRefused'].text });
    if (!fs.existsSync(abs)) return reply.code(404).send({ error: 'not in this build yet', planned: true });
    const text = fs.readFileSync(abs, 'utf8');
    return { path: p, text: text.length > 400_000 ? text.slice(0, 400_000) : text };
  });
}
