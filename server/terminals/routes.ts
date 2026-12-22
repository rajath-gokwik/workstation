// HTTP routes for Terminals + the WebSocket bridge. Registered from app.ts with one line.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Ctx } from '../runs.ts';
import { bus, type BusEvent } from '../events.ts';
import { attachTerminalBridge, type PtyLike, type PtySpawner } from './bridge.ts';
import { Terminals, terminalsConfig } from './service.ts';
import { attachArgs, COMMAND_KINDS, COMMAND_LABEL, TerminalError } from './tmux.ts';

const require = createRequire(import.meta.url);

/** node-pty, loaded on first use (tests never load it). Its prebuilt spawn-helper sometimes loses +x on install. */
let nodePtySpawn: PtySpawner | null = null;
function realPtySpawner(): PtySpawner {
  if (nodePtySpawn) return nodePtySpawn;
  const root = path.dirname(require.resolve('node-pty/package.json'));
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    const helper = path.join(root, 'prebuilds', arch, 'spawn-helper');
    try { if (fs.existsSync(helper) && !(fs.statSync(helper).mode & 0o100)) fs.chmodSync(helper, 0o755); } catch { /* best effort */ }
  }
  const mod = require('node-pty') as { spawn: (f: string, a: string[], o: object) => PtyLike };
  nodePtySpawn = (file, args, o) => mod.spawn(file, args, { name: 'xterm-256color', cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env as Record<string, string> });
  return nodePtySpawn;
}

let spawnerOverride: PtySpawner | null = null;
/** Tests replace the PTY. */
export function setPtySpawner(s: PtySpawner | null): void { spawnerOverride = s; }

export interface TerminalDeps { token: string; allowedHosts: string[]; distDir: string | null }

export function registerTerminals(app: FastifyInstance, ctx: Ctx, deps: TerminalDeps): Terminals {
  const terminals = new Terminals(ctx.store.db, terminalsConfig(ctx.config), (m) => ctx.log(m));

  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof TerminalError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };
  const idOf = (p: unknown) => {
    const n = Number((p as { id: string }).id);
    if (!Number.isInteger(n) || n <= 0) throw new TerminalError('bad id');
    return n;
  };
  const route = (fn: (req: { params: unknown; body: unknown }) => Promise<unknown>) =>
    async (req: { params: unknown; body: unknown }, reply: FastifyReply) => { try { return await fn(req); } catch (e) { return fail(reply, e); } };

  app.get('/api/terminals', route(() => terminals.list()));
  app.get('/api/terminals/options', route(async () => ({
    folders: terminals.folders(),
    commands: COMMAND_KINDS.map((k) => ({ kind: k, label: COMMAND_LABEL[k] })),
  })));
  app.get('/api/terminals/:id', route((req) => terminals.get(idOf(req.params))));
  app.post('/api/terminals/:id/restart', route((req) => terminals.restart(idOf(req.params))));
  app.post('/api/terminals/:id/stop', route((req) => terminals.stop(idOf(req.params))));
  app.post('/api/terminals/:id/open', route(async (req) => { await terminals.openInTerminalApp(idOf(req.params)); return { ok: true }; }));
  app.delete('/api/terminals/:id', route(async (req) => { await terminals.remove(idOf(req.params), { stop: (req as { query?: { stop?: string } }).query?.stop === '1' }); return { ok: true }; }));

  // Browser origins allowed to open a terminal socket: the served UI, and Vite's dev server when not in production.
  const allowedOrigins = deps.allowedHosts.map((h) => `http://${h}`);
  if (!deps.distDir) allowedOrigins.push('http://127.0.0.1:5173', 'http://localhost:5173');
  const close = attachTerminalBridge(app.server, {
    token: deps.token, allowedHosts: deps.allowedHosts, allowedOrigins, log: (m) => ctx.log(m),
    spawn: (f, a, o) => (spawnerOverride ?? realPtySpawner())(f, a, o),
    events: (send) => { const f = (e: BusEvent) => send(JSON.stringify(e)); bus.on('event', f); return () => { bus.off('event', f); }; },
    resolve: async (id) => {
      const r = terminals.row(id);
      if (!r) return { status: 404, reason: 'terminal not found' };
      if (!(await terminals.tmux.hasSession(r.slug))) return { status: 404, reason: 'session not running' };
      return { file: terminals.tmux.bin, args: attachArgs(r.slug), cwd: fs.existsSync(r.cwd) ? r.cwd : '/', env: terminals.tmux.env };
    },
  });
  // Before the HTTP server closes (it would wait on open sockets): detaches browser clients only; tmux keeps running.
  app.addHook('preClose', async () => close());

  // The built-in Maintainer terminal, once the server is up. Never blocks startup.
  app.addHook('onReady', async () => {
    void terminals.ensureConsoleDev().catch((e) => ctx.log(`console dev terminal: ${(e as Error).message}`));
  });

  return terminals;
}
