import fs from 'node:fs';
import path from 'node:path';
import { buildApp } from './app.ts';
import { createEngine } from './engine.ts';
import { loadConfig } from './config.ts';
import { setWorkRoot } from './reports.ts';
import { acquireLock, ensureDataDir, loadOrCreateToken } from './lock.ts';
import { AGENT_CWD, DATA_DIR, DIST_DIR } from './paths.ts';
import crypto from 'node:crypto';
import { liveRunCount, stopAllRuns } from './claude.ts';
import { recoverOnStartup } from './recovery.ts';
import { initialPolicy, startupPolicyCheck, type Ctx } from './runs.ts';
import { Store } from './store.ts';
import { applyTeam } from './team.ts';

process.umask(0o077); // everything we create (db, wal, logs) is owner-only

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

ensureDataDir(DATA_DIR);
fs.mkdirSync(AGENT_CWD, { recursive: true, mode: 0o700 });
const release = acquireLock(DATA_DIR);
const token = loadOrCreateToken(DATA_DIR);
const config = loadConfig(DATA_DIR);
// v3: issue workspaces (session folders + their files) live outside the repo, so its CLAUDE.md never leaks in.
setWorkRoot(config.sessions.workRoot);
fs.mkdirSync(path.join(config.sessions.workRoot, 'issues'), { recursive: true });
const store = new Store(path.join(DATA_DIR, 'console.db'));
fs.chmodSync(path.join(DATA_DIR, 'console.db'), 0o600);

store.purgeOld(config.retentionDays);

const ctx: Ctx = { store, config, dataDir: DATA_DIR, agentCwd: AGENT_CWD, policy: initialPolicy(), instanceId: crypto.randomUUID(), shuttingDown: false, log };
const teamProblem = applyTeam(config);
if (teamProblem) log(teamProblem);
const engine = createEngine(ctx); // watcher starts OFF, always
await recoverOnStartup(ctx); // after the engine: a recovered approval reaching `done` still triggers its wrap-up
const isProd = process.env.NODE_ENV === 'production';
const app = buildApp({
  ctx, token, distDir: isProd ? DIST_DIR : null,
  allowedHosts: [`127.0.0.1:${config.port}`, `localhost:${config.port}`],
}, engine);

const shutdown = async () => {
  if (ctx.shuttingDown) return;
  ctx.shuttingDown = true; // executor runs killed now are left executing for startup recovery
  setTimeout(() => process.exit(1), 15000).unref(); // last resort
  engine.watcher.stop();
  const n = liveRunCount();
  if (n) log(`stopping ${n} running claude process(es)…`);
  await stopAllRuns();
  await new Promise((r) => setTimeout(r, 200)); // let their completion handlers settle before closing the store
  await app.close().catch(() => {});
  store.close();
  release();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', release);

await app.listen({ host: '127.0.0.1', port: config.port });
log(`Workstation on http://127.0.0.1:${config.port}${isProd ? '' : ' (API only; UI via `npm run dev` on :5173)'} · watcher off · executor ${config.executor.live ? 'LIVE' : 'dry-run'}`);

// Read-only runs stay refused until this passes.
startupPolicyCheck(ctx).then(() => {
  log(`tool policy: ${ctx.policy.status}${ctx.policy.reason ? ` — ${ctx.policy.reason}` : ''}`);
  // Items requeued by recovery (interrupted by a restart) would otherwise wait for a watcher tick.
  if (ctx.policy.status === 'ok') {
    const queued = ctx.store.queuedIssues(ctx.config.watcher.maxNewInvestigationsPerTick).map((i) => i.id);
    if (queued.length) { log(`resuming ${queued.length} queued investigation(s)`); engine.investigator.enqueue(queued, true); }
    engine.investigator.kick(); // imported GitHub issues still queued
  }
})
  .catch((e) => log(`tool policy check error: ${(e as Error).message}`));
