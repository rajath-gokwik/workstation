// Atlas wiring: the index's sources, the crew's status (Scribe, Briefer, Maintainer), /api/atlas/*, the session tools
// (atlas_*, secret_run), the Briefer (a new session's briefing) and the Chat session about how knowledge is organised.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { Atlas, AtlasError, type Crew } from './atlas.ts';
import type { Brain } from './brain.ts';
import type { DataService } from './data/service.ts';
import { getSecret, hasService, scrub, setSecret } from './data/keychain.ts';
import { bus } from './events.ts';
import type { Feedback } from './feedback/service.ts';
import type { Knowledge } from './knowledge.ts';
import { msg } from './messages.ts';
import type { Notes } from './notes.ts';
import type { Pm } from './pm.ts';
import type { Ctx } from './runs.ts';
import type { Sessions } from './sessions/service.ts';
import { getProjectsRoot } from './sessions/transcript.ts';
import type { Sleep } from './sleep.ts';
import type { Terminals } from './terminals/service.ts';

/** Keychain entries other tools own; Atlas lists them by name when they exist. */
const KEY_SERVICES = ['gh:github.com', 'kwikscout', 'kwikscout-mcp'];
const CONSOLE_REPO = path.resolve(import.meta.dirname, '..');

/** The first message of the Atlas chat: a plain session about how his knowledge is organised. */
export const CHAT_PROMPT = `Atlas chat: I want to talk about how my knowledge is organised: skills (Personal = ~/.claude/CLAUDE.md, writing, pages,
the team's checkout-oncall and checkout-dev), facts in the brain with their topics, and the crew (Scribe, Briefer, Maintainer).
Check what I say against the actual files and facts (atlas_find, atlas_item, brain_search, Read) before agreeing. Changes go through
atlas_propose (a change to a CLAUDE.md or skill waits on the Atlas page for my Apply) or brain_write. Ask me what I'd like to change.`;
/** One command with the key's value as $WS_SECRET; the value is masked in what comes back. */
export function secretRun(command: string, cwd: string, secret: string): Promise<{ exit: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('/bin/bash', ['-c', command], { cwd: fs.existsSync(cwd) ? cwd : os.homedir(), env: { ...process.env, WS_SECRET: secret }, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
      (e, out, err) => resolve({ exit: e ? (typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : 1) : 0, stdout: scrub(String(out), secret).slice(-20_000), stderr: scrub(String(err), secret).slice(-5_000) }));
  });
}

export interface AtlasWiring {
  ctx: Ctx; data: DataService; notes: Notes; brain: Brain; sessions: Sessions; terminals: Terminals; sleep: Sleep;
  knowledge: Knowledge; feedback: Feedback; pm: Pm; watch: boolean;
}

export function registerAtlas(app: FastifyInstance, w: AtlasWiring): Atlas {
  const { ctx } = w;
  const claudeDir = path.join(os.homedir(), '.claude');
  const meta = <T>(k: string) => ctx.store.getMeta<T>(k);
  const crew = (): Crew[] => {
    const fixed = w.feedback.list().filter((f) => f.status === 'fixed').length;
    const sc = w.sleep.lastNight();
    const did = sc ? [sc.facts && `${sc.facts} facts`, sc.replaced && `${sc.replaced} replaced`, sc.retired && `${sc.retired} retired`, sc.topics && `${sc.topics} topics`, sc.skill && `${sc.skill} skill lines`, sc.sessions && `${sc.sessions} sessions tagged`].filter(Boolean).join(', ') : '';
    return [
      { id: 'sleep', name: 'Scribe', ini: 'S', line: sc ? `Each night writes what sessions learned · last night: ${did || 'nothing new'}` : 'Each night writes what sessions learned into facts and skills', running: true, last: sc?.at ?? null },
      { id: 'briefer', name: 'Briefer', ini: 'B', line: `Gives each new session its facts and related sessions · ${meta<number>('atlas:briefed') ?? 0} so far`, running: true, last: null },
      { id: 'maintainer', name: 'Maintainer', ini: 'M', line: `Fixes Workstation · ${fixed} reports fixed`, running: w.terminals.rows().some((r) => r.pinned), last: null },
    ];
  };
  const keySources = () => [
    ...w.data.db.listSources().filter((s) => s.has_secret).map((s) => ({ name: s.name, purpose: `${s.type} ${s.env} password`, account: s.keychain_account })),
    ...atlas.savedKeys(),
  ];
  const atlas: Atlas = new Atlas({
    db: ctx.store.db, log: ctx.log, dataDir: ctx.dataDir, claudeDir, projectsRoot: getProjectsRoot,
    writeRoots: () => [ctx.config.team.dir, ctx.config.notes.dir].filter(Boolean),
    notes: () => w.notes.list(''),
    sources: () => w.data.listSources().sources,
    keySources: () => keySources(),
    keyServices: KEY_SERVICES, keychainHas: hasService,
    workflowDirs: () => [path.join(claudeDir, 'workflows'), path.join(CONSOLE_REPO, '.claude', 'workflows')],
    crew, brain: w.brain,
    // An issue's session is subtitled with the ticket's own summary (the Titles rule), others with their description (PM #42).
    sessionsById: () => new Map(w.terminals.rows().filter((r) => r.claude_session_id).map((r) => [r.claude_session_id!, {
      id: r.id, name: r.name, note: r.note, sub: (r.owner_type === 'issue' && r.owner_id ? ctx.store.getIssue(r.owner_id)?.title : null) ?? r.note ?? null,
    }])),
  });
  w.brain.guessTopic = (text) => atlas.topicOf(text);
  w.sleep.atlas = atlas;
  atlas.onChange = () => bus.publish({ type: 'atlas' });
  atlas.proposals = () => w.sleep.proposals();
  atlas.decideProposal = async (id, accept) => (accept ? w.knowledge.accept(id) : w.knowledge.skip(id));
  w.brain.onWrite = () => { atlas.touch(); bus.publish({ type: 'atlas' }); };
  bus.on('event', (e: { type: string; what?: string }) => { if (e.type === 'data' && e.what === 'sources') atlas.touch(); });

  // Briefer: general facts and the session's topics (facts, skill section, latest sessions) go into its standing instructions.
  w.sessions.briefing = (about) => { try { return atlas.briefingFor(about); } catch { return null; } };
  // Session tools.
  w.sessions.atlas = async (by, tool, args, cwd) => {
    if (tool === 'atlas_find') return atlas.find(String(args.query ?? ''));
    if (tool === 'atlas_item') return atlas.item(String(args.id ?? ''));
    if (tool === 'atlas_propose') return atlas.propose(by, args);
    if (tool === 'secret_run') {
      const want = String(args.key ?? '').trim().toLowerCase();
      const k = keySources().find((x) => x.name.toLowerCase() === want || x.account === want);
      if (!k) throw new AtlasError(msg('atlas.noKey', { key: String(args.key ?? '') }), 404);
      const v = await getSecret(k.account);
      if (v == null) throw new AtlasError(msg('atlas.keyMissing', { key: k.name }), 409);
      return secretRun(String(args.command ?? ''), cwd, v);
    }
    throw new AtlasError(msg('session.unknownTool', { tool }), 404);
  };

  // After the Scribe's night: the autopilot applies its skill changes.
  w.sleep.after = async () => {
    await atlas.index();
    await atlas.autopilot();
  };

  const err = (reply: FastifyReply, e: unknown) => (e instanceof AtlasError ? reply.code(e.status).send({ error: e.message }) : Promise.reject(e));
  let first: Promise<void> | null = null;
  const ready = () => (first ??= atlas.index().then(() => atlas.autopilot()).then(() => {}, (e) => ctx.log(`atlas: ${(e as Error).message}`)));
  app.get('/api/atlas', async () => { await ready(); return atlas.data(); });
  app.post('/api/atlas/refresh', async () => { await atlas.index(); return { ok: true }; });
  for (const act of ['accept', 'skip', 'undo'] as const) {
    app.post(`/api/atlas/decisions/:id/${act}`, async (req, reply) => {
      const id = (req.params as { id: string }).id;
      try {
        if (act === 'accept') await atlas.accept(id);
        else if (act === 'skip') await atlas.skip(id);
        else await atlas.undo(id);
        return { ok: true };
      } catch (e) { return err(reply, e); }
    });
  }
  app.post('/api/atlas/keys', async (req, reply) => {
    const b = (req.body ?? {}) as { name?: unknown; purpose?: unknown; value?: unknown };
    try { await atlas.saveKey(b, setSecret); return { ok: true }; } catch (e) { return e instanceof Error && !(e instanceof AtlasError) ? reply.code(400).send({ error: e.message }) : err(reply, e); }
  });
  // A past session from a topic's list: its Workstation session when it has one, otherwise a new one that resumes it.
  app.post('/api/atlas/sessions/open', async (req, reply) => {
    const sid = String((req.body as { sid?: unknown } | null)?.sid ?? '');
    const s = atlas.topics().flatMap((t) => t.sessions).find((x) => x.sid === sid);
    if (!s) return reply.code(404).send({ error: msg('atlas.noSession') });
    if (s.terminal != null && w.terminals.row(s.terminal)) return { terminal: s.terminal };
    if (!s.cwd || !fs.existsSync(s.cwd)) return reply.code(409).send({ error: msg('atlas.sessionFolderGone', { folder: s.cwd ?? '?' }) });
    const t = await w.terminals.start({ name: s.title.slice(0, 60), cwd: s.cwd, command: 'claude-bypass', resume: s.sid });
    return { terminal: t.id };
  });
  // Chat: one session about how knowledge is organised; clicking again opens (and so resumes) the same one.
  app.post('/api/atlas/chat', async () => {
    const had = w.terminals.rows().find((r) => r.name === 'Atlas chat' && !r.done);
    if (had) return { terminal: had.id };
    const cwd = path.join(ctx.config.sessions.workRoot, 'atlas-chat');
    fs.mkdirSync(cwd, { recursive: true });
    const t = await w.sessions.create({ name: 'Atlas chat', cwd, description: CHAT_PROMPT });
    return { terminal: t.id };
  });
  if (w.watch) { void ready().then(() => atlas.watch()); app.addHook('onClose', async () => atlas.stop()); }
  return atlas;
}
