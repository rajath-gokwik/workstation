// Sessions: every issue and every session on the Sessions page is interactive Claude Code in tmux (rows in `terminals`).
// This layer writes the hook settings + per-owner MCP config the sessions start with, keeps what the hooks report
// (gates waiting for a keypress, last event), starts/resumes owner sessions, handles the oncall-console MCP calls,
// and builds the page view (live terminal + status). See DESIGN.md.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isBlockerKind, normalizeForSource, parseInvestigation, stateForResult, type BlockerKind } from '../contract.ts';

const BLOCKER_LABEL: Record<BlockerKind, string> = { fix_in_review: 'fix in review', needs_you: 'needs you', tool_down: 'a system is down', awaiting_answer: 'awaiting an answer' };
import { bus } from '../events.ts';
import { ensureReportsDir, issueFolder, renderPdfs, reportsDir } from '../reports.ts';
import type { Ctx } from '../runs.ts';
import type { IssueRow } from '../store.ts';
import { canTransition, type State } from '../states.ts';
import { msg } from '../messages.ts';
import { kwikscoutReachable } from '../kwikscout.ts';
import type { Terminals, TerminalRow, TerminalView } from '../terminals/service.ts';
import { terminalsConfig } from '../terminals/service.ts';
import { hasTeam, team, ticketIn, type RouteStation } from '../team.ts';
import { TerminalError, slugify } from '../terminals/tmux.ts';
import { GATE_MATCHER } from '../../scripts/session-hook.mjs';
import { sessionMcpConfig, type Owner } from './mcp.ts';
import { parseRoles, parseSent, parseStages, PR_ROLES, roleOf, sentLabel, stageFrom, type PrRole } from './journey.ts';
import { attachPrompt, donePrompt, reviewPrompt, rereviewPrompt, testPrompt, freshStartLine, handoffPrompt, incidentJoinPrompt, issueActivityPrompt, issueInstructions, issueStartLine, issueWrapupPrompt, handlerWrapupPrompt, RECHECK, quickPrompt, sessionInstructions, workPrompt } from './prompts.ts';
import { emptyPr, myLogin, openInBrowser, parsePrList, PR_URL, readPr, type PrView } from './prs.ts';
import { parsePages } from '../prsPage.ts';
import { draftFrom, emptyDraft, parseReviews, postReview, prHead, prParts, reviewName, VERDICTS, type ReviewDraft, type Verdict } from './review.ts';
import { sessionDiff, type RepoDiff } from './diff.ts';
import { contextTokens, findTranscript, kwikStage, readTranscript, withGradesFrom, type KwikStage } from './transcript.ts';
import type { Leftover, Level } from '../machine.ts';
import type { Notes } from '../notes.ts';
import type { Brain } from '../brain.ts';
import { trail, type Stop } from '../trail.ts';
import type { Pm } from '../pm.ts';

export interface Gate { tool: string; input: unknown; reason: string; decision: 'ask' | 'deny' | 'question'; at: string }
interface HookState { event: string; at: number; gate: Gate | null; notice: string | null }

export interface TestStep { name: string; ok: boolean; note: string | null }
export interface TestRun { state: 'running' | 'passed' | 'failed'; started_at: string; steps: TestStep[]; report: string | null; gif: string | null; screenshots: string[] }
export const parseTest = (json: string | null): TestRun | null => { try { return json ? JSON.parse(json) as TestRun : null; } catch { return null; } };

export interface SessionView {
  terminal: TerminalView;
  prs: (PrView & { role: PrRole })[];
  /** What the session reported per route station (report_stage), and the writes in your name you approved. */
  stages: ReturnType<typeof parseStages>; sent: ReturnType<typeof parseSent>;
  /** The last Test run, or null before the first. */
  test: TestRun | null;
  /** Review sessions: one draft per PR of the ticket (empty for other sessions). */
  reviews: ReviewDraft[];
  /** Design / review pages the session published (report_page). */
  pages: { url: string; title: string }[];
  /** Ticket the test screenshots go to (Attach to ticket). */
  jira_key: string | null;
  /** The team's way to prod (route strip), when it has one. */
  route: RouteStation[];
  /** working · asking (a keypress is waiting) · idle (waiting for you) · stopped · exited */
  status: 'working' | 'asking' | 'idle' | 'stopped' | 'exited' | 'starting';
  gate: Gate | null;
  /** A fresh start is in progress: the session is writing its handoff. */
  fresh_starting: boolean;
  /** Stopped sessions: where it left off (his last prompt, Claude's last text), from the saved transcript. */
  last: { prompt: string | null; reply: string | null; at: string | null } | null;
}

/** A Claude session that counts against maxLive: not the Maintainer, not stopped, running Claude. */
const isLive = (v: TerminalView) => !v.pinned && v.status !== 'stopped' && v.claude != null;

const REPO = path.resolve(import.meta.dirname, '..', '..');
const HOOK = path.join(REPO, 'scripts', 'session-hook.mjs');

export class Sessions {
  private hooks = new Map<number, HookState>();
  /** Finished sessions whose wrap-up turn is running; removed when it stops. */
  private wrapping = new Set<number>();
  private prCache = new Map<number, PrView[]>();
  private refreshing = new Map<number, Promise<PrView[]>>();
  /** Files console problems (wired to feedback.auto in app.ts). */
  fileFeedback: (owner: Owner, title: string, detail: string) => number | null = () => null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Memory pressure (set in app.ts from Machine): above green, the queue and review pickup start nothing. */
  pressure: () => Level = () => 'green';
  /** Kills a leftover process (set in app.ts from Machine). */
  killLeftover: (pid: number) => Promise<void> = async () => {};
  /** Set in app.ts: the notes folder (notes_* tools) and the PM agent (pm_signals, propose_improvement). */
  notes: Notes | null = null;
  brain: Brain | null = null;
  /** Set in app.ts: Atlas's Briefer — the topic briefing a new session on that topic starts with (null = no topic). */
  briefing: ((about: string) => string | null) | null = null;
  /** Set in app.ts: the Atlas tools (atlas_*, secret_run); cwd = the session's folder. */
  atlas: ((by: string, tool: string, args: Record<string, unknown>, cwd: string) => Promise<unknown>) | null = null;
  /** Set in app.ts: a new reply draft (the twin guesses his call on it). */
  onDraft: (issue: number, version: number, text: string) => void = () => {};
  pm: Pm | null = null;

  /** The gate a session is waiting on (Home answers it in place). */
  gateOf(id: number): Gate | null { return this.hooks.get(id)?.gate ?? null; }
  /** When the session's last turn ended (its latest hook event was Stop), ISO; null when unknown. */
  turnAt(id: number): string | null { const h = this.hooks.get(id); return h?.event === 'Stop' ? new Date(h.at).toISOString() : null; }

  /** His last prompt and Claude's last text, for a stopped session's page (no resume needed to see where it was). */
  private lastExchange(row: TerminalRow): SessionView['last'] {
    const file = this.terminals.transcriptFile(row);
    if (!file) return null;
    const items = readTranscript(file).items;
    const find = (k: string) => { for (let i = items.length - 1; i >= 0; i--) if (items[i].k === k) return items[i] as { text: string; at: string | null }; return null; };
    const p = find('user'), r = find('text');
    return p || r ? { prompt: p?.text ?? null, reply: r?.text ?? null, at: r?.at ?? p?.at ?? null } : null;
  }

  constructor(private ctx: Ctx, readonly terminals: Terminals) {
    const dir = path.join(ctx.dataDir, 'sessions');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const settingsFile = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify(this.settings(), null, 2) + '\n', { mode: 0o600 });
    terminals.launcher = {
      settings: () => settingsFile,
      mcpConfig: (r) => {
        const owner: Owner = r.owner_type === 'issue' && r.owner_id ? { type: 'issue', id: r.owner_id } : { type: 'session', id: r.id };
        const f = path.join(dir, `mcp-${owner.type}-${owner.id}.json`);
        fs.writeFileSync(f, sessionMcpConfig({ port: ctx.config.port, dataDir: ctx.dataDir, owner }) + '\n', { mode: 0o600 });
        return f;
      },
      env: () => ({ OC_PORT: String(ctx.config.port), OC_DATA_DIR: ctx.dataDir }),
      instructions: (r) => this.instructionsFor(r),
    };
    terminals.onStarted = (r) => bus.publish({ type: 'session', terminal: r.id });
  }

  /** The standing instructions a session starts (and resumes) with — in its system prompt, not the conversation. */
  private instructionsFor(r: TerminalRow): string | null {
    if (r.pinned || r.command === 'shell') return null;
    const brief = (about: string) => { const b = this.briefing?.(about); return b ? `\n\n${b}` : ''; };
    if (r.owner_type === 'issue' && r.owner_id) {
      const i = this.ctx.store.getIssue(r.owner_id);
      return i ? issueInstructions(i, r.cwd, this.ctx.store.children(i.id), this.ctx.config.skillDir, terminalsConfig(this.ctx.config).repoRoots.join(', ')) + brief(`${i.title} ${i.raw_excerpt ?? ''}`.slice(0, 4000)) : null;
    }
    return sessionInstructions({ jira_key: r.jira_key, note: r.note, quick_at: r.quick_at }, r.cwd, this.ctx.config.devSkillDir) + brief(`${r.name} ${r.note ?? ''}`);
  }

  /** Hook wiring for every console session: the gate on PreToolUse, live status from the rest. */
  settings(): object {
    const cmd = `"${process.execPath}" "${HOOK}"`;
    const h = (matcher?: string) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd, timeout: 10 }] }];
    return { hooks: { PreToolUse: h(GATE_MATCHER), PostToolUse: h(GATE_MATCHER), Stop: h(), Notification: h(), UserPromptSubmit: h(), SessionStart: h() } };
  }

  /** Background upkeep: stop idle sessions of finished work, start queued issues. */
  start(): void {
    void this.pollPrs(); // at startup too: PR strips and Home's CI rows are empty until the first read (#1, 10 Dec)
    this.timer = setInterval(() => {
      void this.upkeep().catch((e) => this.ctx.log(`sessions upkeep: ${(e as Error).message}`));
      void this.pollPrs();
    }, 3 * 60_000);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  // ---------- hooks ----------

  onHook(b: { terminal?: unknown; event?: unknown; session_id?: unknown; tool_name?: unknown; tool_input?: unknown; decision?: unknown; reason?: unknown; message?: unknown }): void {
    const id = Number(b.terminal);
    const row = Number.isInteger(id) ? this.terminals.row(id) : null;
    if (!row) return;
    const event = String(b.event ?? '');
    const prev = this.hooks.get(id) ?? { event: '', at: 0, gate: null, notice: null };
    const st: HookState = { ...prev, event, at: Date.now() };
    if (event === 'PreToolUse' && (b.decision === 'ask' || b.decision === 'deny' || b.decision === 'question')) {
      st.gate = { tool: String(b.tool_name ?? ''), input: b.tool_input ?? null, reason: String(b.reason ?? ''), decision: b.decision, at: new Date().toISOString() };
    } else if (event === 'UserPromptSubmit' || event === 'Stop' || event === 'SessionStart') {
      st.gate = null;
    }
    // You typed into it: the Tasks list sorts it to the top. Prompts Workstation typed (wrap-up, notes) don't count.
    if (event === 'UserPromptSubmit' && Date.now() - (this.terminals.lastSent.get(id) ?? 0) > 15_000) this.terminals.touch(id);
    // Finish: the wrap-up turn started; when it ends the session is removed (21 Dec).
    if (event === 'UserPromptSubmit' && this.finishing(row)) this.wrapping.add(id);
    // A gated write in your name ran (you approved it): one line in the session's Sent trail.
    if (event === 'PostToolUse' && typeof b.tool_name === 'string') {
      const sent = [...parseSent(row.sent_json), { at: new Date().toISOString(), what: sentLabel(b.tool_name, (b.tool_input ?? null) as Record<string, unknown> | null) }].slice(-30);
      this.terminals.setFields(id, { sent_json: JSON.stringify(sent) });
      bus.publish({ type: 'session', terminal: id });
      return;
    }
    if (event === 'Notification') st.notice = typeof b.message === 'string' ? b.message : null;
    if (event === 'Stop') st.notice = null;
    this.hooks.set(id, st);
    if (typeof b.session_id === 'string' && /^[0-9a-f-]{36}$/.test(b.session_id) && b.session_id !== row.claude_session_id) {
      this.ctx.store.db.prepare('UPDATE terminals SET claude_session_id = ? WHERE id = ?').run(b.session_id, id);
    }
    bus.publish({ type: 'session', terminal: id });
    if (row.owner_type === 'issue' && row.owner_id) bus.publish({ type: 'issue', id: row.owner_id });
    if (event === 'Stop' && row.owner_type === 'issue' && row.owner_id) void this.afterIssueTurn(row.owner_id);
    if (event === 'Stop') { this.launching.delete(id); this.kickQueue(); }
    if (event === 'Stop' && this.wrapping.delete(id)) void this.terminals.remove(id, { stop: true }).then(() => bus.publish({ type: 'session', terminal: id }), (e) => this.ctx.log(`session ${row.slug}: not removed after wrap-up: ${(e as Error).message}`));
  }

  // ---------- view ----------

  async view(id: number): Promise<SessionView> {
    const t = await this.terminals.get(id);
    const row = this.terminals.row(id)!;
    const hs = this.hooks.get(id);
    const status: SessionView['status'] = t.status === 'stopped' ? 'stopped' : t.status === 'exited' ? 'exited'
      : t.claude ?? (t.program ? 'idle' : 'starting');
    const me = myLogin();
    const roles = parseRoles(row.pr_roles_json);
    const prs = this.prsOf(row).map((p) => ({ ...p, role: roleOf(p.url, roles, p.author_login, me) }));
    return { terminal: t, prs, stages: parseStages(row.stages_json), sent: parseSent(row.sent_json), test: parseTest(row.test_json), reviews: parseReviews(row.review_json), pages: parsePages(row.pages_json), jira_key: this.ticketOf(row), route: team().route ?? [], status, gate: status === 'asking' ? hs?.gate ?? null : null, fresh_starting: this.freshStarting.has(id), last: status === 'stopped' ? this.lastExchange(row) : null };
  }

  /** PRs page → Review: one session per ticket, reviewing all its PRs (#98), in the first PR's local checkout when there is one. */
  async startReview(raw: unknown): Promise<TerminalView> {
    const urls = [...new Set((Array.isArray(raw) ? raw : [raw]).map((u) => String(u ?? '').trim()))];
    const p = prParts(urls[0]);
    if (!p || !urls.every((u) => prParts(u))) throw new TerminalError(msg('session.badPrUrls', { detail: '' }));
    const have = this.terminals.rows().find((r) => parseReviews(r.review_json).some((d) => urls.includes(d.pr)));
    if (have) return this.terminals.get(have.id);
    const name = p.repo.split('/')[1];
    const local = this.terminals.cfg.repoRoots.map((root) => path.join(root, name)).find((d) => fs.existsSync(path.join(d, '.git')));
    const prompt = reviewPrompt(urls);
    const v = await this.terminals.start({ name: `Review ${name}#${p.number}`, cwd: local ?? this.terminals.home, prompt, note: prompt });
    this.terminals.setFields(v.id, { prs_json: JSON.stringify(urls), review_json: JSON.stringify(urls.map(emptyDraft)) });
    void this.refreshPrs(v.id).catch(() => {});
    return v;
  }

  /** Post review: exactly what he approved on the card, as one GitHub review, read back. */
  async postReview(id: number, body: Record<string, unknown>): Promise<ReviewDraft> {
    const r = this.terminals.row(id);
    const ds = r ? parseReviews(r.review_json) : [];
    const d = ds.length === 1 ? ds[0] : ds.find((x) => x.pr === body.pr);
    if (!r || !d?.proposed) throw new TerminalError(msg('session.noReview'), 404);
    const verdict = body.verdict as Verdict;
    const findings = (Array.isArray(body.findings) ? body.findings : []).flatMap((f: { id?: unknown; body?: unknown }) =>
      Number.isInteger(f?.id) && typeof f.body === 'string' ? [{ id: f.id as number, body: f.body.slice(0, 4000) }] : []);
    if (!VERDICTS.includes(verdict) || typeof body.body !== 'string') throw new TerminalError(msg('session.noReview'));
    let out: { url: string; head: string; comments: number };
    try { out = await postReview(d, { verdict, body: body.body, findings }); } catch (e) { throw new TerminalError(msg('session.reviewFailed', { detail: (e as Error).message }), 502); }
    const next: ReviewDraft = { ...d, posted: { at: new Date().toISOString(), url: out.url, head: out.head, verdict, comments: out.comments } };
    this.terminals.setFields(id, { review_json: JSON.stringify(ds.map((x) => (x === d ? next : x))) });
    bus.publish({ type: 'session', terminal: id });
    void this.terminals.send(id, `You posted the review (${verdict.toLowerCase().replace('_', ' ')}, ${out.comments} comment${out.comments === 1 ? '' : 's'}): ${out.url}`).catch(() => {});
    return next;
  }

  /** What counts as a review for you: set in app.ts to the review queue's PRs (not GitHub requests). */
  reviewUrls: () => Promise<string[][]> = async () => [];
  /** Set in app.ts: the review board ticket these PRs are under, if any. */
  reviewTicket: (urls: string[]) => string | null = () => null;

  /**
   * Watcher on: start a review session for each queue row (a ticket's PRs) with a new PR (at most `max` per pass). The first pass only
   * records what is already waiting (data/sessions/review-seen.json), so turning the watcher on doesn't start a backlog.
   */

  async pickupReviews(max = 2): Promise<string[]> {
    if (this.pressure() !== 'green') return [];
    const file = path.join(this.ctx.dataDir, 'sessions', 'review-seen.json');
    let seen: string[] | null = null;
    try { seen = JSON.parse(fs.readFileSync(file, 'utf8')) as string[]; } catch { /* first pass */ }
    const groups = await this.reviewUrls();
    const urls = groups.flat();
    const fresh = seen ? groups.filter((g) => g.some((u) => !seen!.includes(u))).slice(0, max) : [];
    const started: string[] = [];
    for (const g of fresh) {
      try { await this.startReview(g); started.push(...g); } catch (e) { this.ctx.log(`review pickup ${g.join(' ')}: ${(e as Error).message}`); }
    }
    const keep = [...new Set([...(seen ?? []).filter((u) => urls.includes(u)), ...(seen ? started : urls)])];
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(keep), { mode: 0o600 });
    return started;
  }

  /** A posted review whose PR moved on: ask the session to review just the new commits, once per head. */
  private async checkRereview(r: TerminalRow): Promise<void> {
    const ds = parseReviews(r.review_json);
    for (const d of ds) {
      if (!d.posted || d.rereview_head) continue;
      const head = await prHead(d.pr).catch(() => null);
      if (!head || head === d.posted.head) continue;
      d.rereview_head = head;
      this.terminals.setFields(r.id, { review_json: JSON.stringify(ds) });
      await this.terminals.send(r.id, rereviewPrompt(d.pr, d.posted.head, head));
    }
  }

  /** The Jira ticket a session works on: its own key, or its issue's when that is a Jira issue. */
  ticketOf(r: TerminalRow): string | null {
    if (r.jira_key) return r.jira_key;
    const i = r.owner_type === 'issue' && r.owner_id != null ? this.ctx.store.getIssue(r.owner_id) : undefined;
    if (i) return i.source === 'jira' ? i.external_id : null;
    return r.review_json && hasTeam() ? ticketIn(this.prsOf(r).map((p) => p.title ?? '')) : null; // a review: the ticket its PR names
  }

  /** Test button: approve one deploy comment (the team's command) for this session, then ask it to run the team's test recipe. */
  async startTest(id: number, nowMs = Date.now()): Promise<void> {
    const r = this.terminals.row(id);
    if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
    if (r.command === 'shell') throw new TerminalError(msg('session.testNeedsClaude'));
    const dir = path.join(this.ctx.dataDir, 'sessions', 'grants');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${id}-deploy`), `${nowMs + 3 * 3600_000}\n${team().test.deployCommand}`, { mode: 0o600 });
    const run: TestRun = { state: 'running', started_at: new Date(nowMs).toISOString(), steps: [], report: null, gif: null, screenshots: [] };
    this.terminals.setFields(id, { test_json: JSON.stringify(run) });
    await this.terminals.send(id, testPrompt());
    bus.publish({ type: 'session', terminal: id });
  }

  /** Attach to ticket: the click approves this one upload; the session does it and reads the ticket back. */
  async attachTest(id: number): Promise<void> {
    const r = this.terminals.row(id);
    if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
    const key = this.ticketOf(r);
    const shots = parseTest(r.test_json)?.screenshots ?? [];
    if (!key || !shots.length) throw new TerminalError(msg('session.nothingToAttach'));
    await this.terminals.send(id, attachPrompt(key, shots));
  }

  /** Opens the test's report or GIF in its default Mac app; only paths the session reported. */
  openTestFile(id: number, which: 'report' | 'gif'): void {
    const r = this.terminals.row(id);
    const f = r ? parseTest(r.test_json)?.[which] : null;
    if (!f || !fs.existsSync(f)) throw new TerminalError(msg('session.testFileMissing'), 404);
    execFile('open', [f], { timeout: 10_000 }, () => {});
  }

  /** A route station's screenshots the session reported (report_stage), opened in Preview. */
  openStageShots(id: number, stage: unknown): void {
    const r = this.terminals.row(id);
    const files = (r ? parseStages(r.stages_json)[String(stage)]?.screenshots ?? [] : []).filter((f) => fs.existsSync(f));
    if (!files.length) throw new TerminalError(msg('session.testFileMissing'), 404);
    execFile('open', files, { timeout: 10_000 }, () => {});
  }

  /** Unpushed and uncommitted changes in the session's folder and every repo it edited. */
  async diff(id: number): Promise<RepoDiff[]> {
    const r = this.terminals.row(id);
    if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
    const file = this.terminals.transcriptFile(r);
    return sessionDiff(r.cwd, file ? readTranscript(file).files : []);
  }

  /** How the issue's session got to its answer (issue page trail). */
  trailOf(issueId: number): Stop[] {
    const row = this.issueRow(issueId);
    const file = row ? this.terminals.transcriptFile(row) : null;
    return file ? trail(readTranscript(file).items) : [];
  }

  /** The KwikScout stage of the session answering this issue (its incident's session for a member). */
  /** Re-read only when a transcript grew: /api/issues read all ~170 in full on every call (2.1 s, PM #28). */
  private kwikCache = new Map<number, { sizes: string; stage: KwikStage | null }>();
  kwik(issueId: number): KwikStage | null {
    const row = this.issueRow(issueId);
    const file = row ? this.terminals.transcriptFile(row) : null;
    // Taken over by another session: its wrap-up grades this issue's record there.
    const by = this.ctx.store.rootOf(issueId)?.handled_by;
    const handler = by && by !== row?.id ? this.terminals.row(by) : null;
    const hfile = handler ? this.terminals.transcriptFile(handler) : null;
    const sizes = [file, hfile].map((f) => `${f}:${f ? fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0 : 0}`).join('|');
    const hit = this.kwikCache.get(issueId);
    if (hit?.sizes === sizes) return hit.stage;
    const own = file ? kwikStage(readTranscript(file).items) : null;
    const stage = own && hfile ? withGradesFrom(own, readTranscript(hfile).items) : own;
    this.kwikCache.set(issueId, { sizes, stage });
    return stage;
  }

  /** Sessions writing their handoff before a fresh start (shown on the page). */
  private freshStarting = new Set<number>();
  isFreshStarting(id: number): boolean { return this.freshStarting.has(id); }

  /**
   * Restart = a fresh conversation with a handoff (Rajath: long-lived sessions drift through compactions). The
   * running session writes a handoff of checkable facts to data/sessions/handoffs/, then a new conversation starts in
   * the same folder and reads it first. The old conversation stays on disk (resumable). No handoff within the timeout
   * (stuck, not Claude) → fresh start anyway, pointing at the old transcript.
   */
  async freshStart(id: number, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<{ handoff: string | null }> {
    const r = this.terminals.row(id);
    if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
    if (r.command === 'shell') { await this.terminals.restart(id); return { handoff: null }; }
    if (this.freshStarting.has(id)) throw new TerminalError(msg('session.freshRunning'), 409);
    this.freshStarting.add(id);
    bus.publish({ type: 'session', terminal: id });
    try {
      const dir = path.join(this.ctx.dataDir, 'sessions', 'handoffs');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${r.slug}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
      const oldTranscript = this.terminals.transcriptFile(r);
      let wrote = false;
      try {
        await this.terminals.send(id, handoffPrompt(file));
        const until = Date.now() + (opts.timeoutMs ?? 8 * 60_000);
        let lastSize = -1;
        while (Date.now() < until) {
          await new Promise((res) => setTimeout(res, opts.pollMs ?? 3000));
          const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
          if (size > 0 && size === lastSize) { wrote = true; break; } // written and not growing any more
          lastSize = size;
        }
      } catch (e) { this.ctx.log(`session ${r.slug}: no handoff (${(e as Error).message})`); }
      await this.terminals.restartFresh(id, freshStartLine(wrote ? file : null, oldTranscript));
      this.ctx.log(`session ${r.slug}: fresh start${wrote ? ` with handoff ${path.basename(file)}` : ' without a handoff'}`);
      return { handoff: wrote ? file : null };
    } finally {
      this.freshStarting.delete(id);
      bus.publish({ type: 'session', terminal: id });
    }
  }

  /** Light status for lists (no transcript). */
  async brief(type: 'issue', ownerId: number): Promise<{ terminal: number; status: SessionView['status'] } | null> {
    const r = this.terminals.rowByOwner(type, ownerId);
    if (!r) return null;
    const t = (await this.terminals.list()).find((x) => x.id === r.id);
    if (!t) return null;
    return { terminal: r.id, status: t.status === 'stopped' ? 'stopped' : t.status === 'exited' ? 'exited' : t.claude ?? 'starting' };
  }

  // ---------- issues ----------

  /** The session answering this issue: an incident member is answered by its incident's session. */
  issueRow(issueId: number): TerminalRow | null {
    const root = this.ctx.store.rootOf(issueId);
    return root ? this.terminals.rowByOwner('issue', root.id) : null;
  }

  private issueName(i: IssueRow): string {
    return (i.source === 'jira' ? i.external_id : i.source === 'github' ? `${i.external_id.split('/')[1]}` : `${i.source} ${i.title}`).slice(0, 60);
  }

  /** Issue sessions started by the queue whose first turn hasn't ended yet (their screen may not say "working" yet). */
  private launching = new Map<number, number>();
  static readonly LAUNCH_GRACE_MS = 3 * 60_000;

  /** Working issue sessions (for the parallel cap): working on screen, just launched, or running with its issue still investigating. */
  private async activeIssueSessions(): Promise<number> {
    const views = await this.terminals.list(true);
    const now = Date.now();
    for (const [id, at] of this.launching) if (now - at > Sessions.LAUNCH_GRACE_MS) this.launching.delete(id);
    // Also every running session whose issue is still investigating: right after a restart the screens aren't read yet.
    const investigating = (v: { owner_id: number | null; status: string }) =>
      v.status === 'running' && v.owner_id != null && this.ctx.store.getIssue(v.owner_id)?.state === 'investigating';
    return views.filter((v) => v.owner_type === 'issue' && (v.claude === 'working' || this.launching.has(v.id) || investigating(v))).length;
  }

  /**
   * Starts (or resumes) an issue's session. `auto` (watcher) respects the parallel cap and returns 'busy' when full.
   * An issue that already has a session gets `followUp` typed into it instead of a new investigation.
   */
  async startIssue(issueId: number, opts: { auto?: boolean; followUp?: string | null } = {}): Promise<'started' | 'sent' | 'busy'> {
    const { store } = this.ctx;
    const i = store.rootOf(issueId); // a member's work happens in its incident's session
    if (!i) throw new TerminalError(msg('issue.notFound'), 404);
    issueId = i.id;
    const own = this.issueRow(issueId); // already running: typing a line into it costs no memory or slot
    const live = !!own && (await this.terminals.list(true)).some((v) => v.id === own.id && isLive(v));
    if (opts.auto && !live && (this.pressure() !== 'green' || (await this.activeIssueSessions()) >= this.ctx.config.sessions.maxParallel || (await this.liveSessions()) >= this.ctx.config.sessions.maxLive)) return 'busy';
    const cwd = ensureReportsDir(reportsDir(this.ctx.dataDir, issueId));
    let row = this.issueRow(issueId);
    let how: 'started' | 'sent';
    if (!row) {
      const members = store.children(issueId);
      const prompt = opts.followUp ? `${issueStartLine(i, members)}\n\n${opts.followUp}` : issueStartLine(i, members);
      const v = await this.terminals.start({ name: this.issueName(i), cwd, owner: { type: 'issue', id: issueId }, prompt });
      row = this.terminals.row(v.id)!;
      this.launching.set(row.id, Date.now());
      how = 'started';
    } else {
      // Remember where it stood: a re-check that ends with nothing new proposed puts it back (afterIssueTurn).
      store.setMeta(`recheck:${issueId}`, { from: i.state, note: i.state_note, inv: i.inv_version });
      const text = opts.followUp ?? RECHECK;
      how = (await this.terminals.send(row.id, text)) === 'started' ? 'started' : 'sent';
    }
    if (canTransition(i.state as State, 'investigating')) store.transition(issueId, 'investigating', 'Claude is working in the session');
    bus.publish({ type: 'issue', id: issueId });
    return how;
  }

  /** A new item joined an incident: its session is told (resumed if stopped); nothing happens until it has one. */
  async notifyJoined(rootId: number, memberId: number): Promise<boolean> {
    const row = this.terminals.rowByOwner('issue', rootId);
    const m = this.ctx.store.getIssue(memberId);
    if (!row || !m) return false;
    await this.terminals.send(row.id, incidentJoinPrompt(m));
    return true;
  }

  /** New Jira activity on an issue with a session: typed into it (cheap — the context is already there). */
  async notifyActivity(issueId: number, what: string): Promise<boolean> {
    const row = this.issueRow(issueId);
    if (!row) return false;
    await this.terminals.send(row.id, issueActivityPrompt(what));
    return true;
  }

  /** Wrap-up for issues another session took over: typed into that session, once, for all of them. */
  async wrapupInHandler(terminalId: number, issues: { source: string; external_id: string; id: number }[], closedHow: string): Promise<boolean> {
    if (!this.terminals.row(terminalId)) return false;
    // each issue's own conversation (its discussion with Rajath), for the grade and the skill
    const withTalk = issues.map((i) => {
      const own = this.terminals.rowByOwner('issue', i.id);
      return { ...i, transcript: own?.claude_session_id ? findTranscript(own.claude_session_id, own.cwd) : null };
    });
    await this.terminals.send(terminalId, handlerWrapupPrompt(withTalk, closedHow));
    return true;
  }

  /** Done → the wrap-up runs inside the issue's own session (it already has full tools and the whole story). */
  async wrapupInSession(issueId: number, closedHow: string): Promise<boolean> {
    const row = this.issueRow(issueId);
    const i = this.ctx.store.rootOf(issueId);
    if (!row || !i) return false;
    await this.terminals.send(row.id, issueWrapupPrompt(i, closedHow, this.ctx.store.children(i.id)));
    return true;
  }

  /** A turn ended. An issue still "investigating" with nothing proposed stays so; the page shows "waiting for you". */
  private async afterIssueTurn(issueId: number): Promise<void> {
    try { await renderPdfs(reportsDir(this.ctx.dataDir, issueId), this.ctx.log); } catch { /* best effort */ }
    this.restoreAfterRecheck(issueId);
    bus.publish({ type: 'issue', id: issueId });
  }

  /**
   * A re-check (or a message) moved the issue to investigating; the turn ended without a new propose_reply ("nothing
   * changed"). Put it back where its last findings say, so the card shows again — CHECKOUT-30638 sat in investigating
   * from 2 Dec with its draft and no card. Never after anything of that version posted.
   */
  restoreAfterRecheck(issueId: number): boolean {
    const { store } = this.ctx;
    const key = `recheck:${issueId}`;
    const m = store.getMeta<{ from: string; note: string | null; inv: number }>(key);
    if (!m) return false;
    const i = store.getIssue(issueId);
    if (!i || i.state !== 'investigating' || i.inv_version !== m.inv || !i.result_json) { if (i?.state !== 'investigating') store.setMeta(key, null); return false; }
    const r = store.result(i);
    if (!r) return false;
    const posted = store.approvals(i.id).some((a) => a.inv_version === i.inv_version && !['refused', 'failed'].includes(a.status));
    if (posted) return false;
    const to = m.from === 'ready' ? m.from : stateForResult(r);
    if (!canTransition('investigating', to as State)) return false;
    store.transition(i.id, to as State, m.from === to ? m.note : null);
    store.setMeta(key, null);
    this.ctx.log(`issue #${i.id}: re-check ended with nothing new proposed; back to ${to}`);
    return true;
  }

  // ---------- work sessions (everything that isn't an issue) ----------

  /**
   * A new session: a name, a folder, the command, and an optional description. A description (or a Jira key in it or
   * the name) makes it work: the first prompt carries it with the checkout-dev workflow and report_prs.
   */
  async create(input: { name: unknown; cwd: unknown; command?: unknown; description?: unknown }): Promise<TerminalView> {
    const note = typeof input.description === 'string' && input.description.trim() ? input.description.trim().slice(0, 20_000) : null;
    const key = (/\b([A-Z][A-Z0-9]+-\d+)\b/.exec(`${String(input.name ?? '')} ${note ?? ''}`.toUpperCase()) ?? [])[1] ?? null;
    const name = typeof input.name === 'string' && input.name.trim() ? input.name : (key ?? '');
    const command = input.command ?? 'claude-bypass';
    const claude = command !== 'shell';
    const prompt = claude && (note || key) ? workPrompt({ name: String(name), jira_key: key, note }) : null;
    if (!slugify(String(name))) throw new TerminalError(msg('terminal.nameRequired'));
    return this.terminals.start({ name, cwd: input.cwd, command, prompt, note, jira_key: key });
  }

  /** Quick check: paste a link, key or sentence; no name, no folder. The session names itself (set_title). */
  async quick(text: unknown): Promise<TerminalView> {
    const t = typeof text === 'string' ? text.trim().slice(0, 4_000) : '';
    if (!t) throw new TerminalError(msg('session.quickEmpty'));
    const at = new Date();
    const cwd = path.join(this.ctx.config.sessions.workRoot, 'quick', at.toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(cwd, { recursive: true });
    const name = `quick ${String(at.getHours()).padStart(2, '0')}${String(at.getMinutes()).padStart(2, '0')}`;
    return this.terminals.start({ name, cwd, command: 'claude-bypass', prompt: quickPrompt(t), note: t, quick_at: at.toISOString() });
  }

  /** ☆: pin a session to the top of Tasks and the sidebar, or unpin it. */
  /** + Link ticket on a session without one (a quick check that grew into dev work). */
  setTicket(id: number, raw: unknown): void {
    if (!this.terminals.row(id)) throw new TerminalError(msg('terminal.notFound'), 404);
    const key = String(raw ?? '').trim().toUpperCase().match(/^(?:https:\/\/\S+\/browse\/)?([A-Z][A-Z0-9]+-\d+)$/i)?.[1]?.toUpperCase();
    if (!key) throw new TerminalError(msg('session.badTicket'));
    this.terminals.setFields(id, { jira_key: key });
    bus.publish({ type: 'session', terminal: id });
  }

  star(id: number, on: boolean): void {
    if (!this.terminals.row(id)) throw new TerminalError(msg('terminal.notFound'), 404);
    this.terminals.setFields(id, { starred_at: on ? new Date().toISOString() : null });
    bus.publish({ type: 'session', terminal: id });
  }

  prsOf(r: TerminalRow): PrView[] {
    const cached = this.prCache.get(r.id) ?? [];
    return parsePrList(r.prs_json).map((u) => cached.find((p) => p.url === u) ?? emptyPr(u));
  }

  /** One refresh per session at a time. Only an issue's session closes by itself (its fix PR merged); tasks and reviews close by hand (21 Dec). */
  refreshPrs(id: number): Promise<PrView[]> {
    const cur = this.refreshing.get(id);
    if (cur) return cur;
    const p = (async () => {
      const r = this.terminals.row(id);
      if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
      const out = await Promise.all(parsePrList(r.prs_json).map((u) => readPr(u)));
      // An issue's session is done when the last PR merged or closed after you last used it: one you reopened or typed
      // into since stays open, across restarts too (#90, #94). Tasks and reviews only ever close by hand (21 Dec).
      const lastSettled = out.map((x) => x.settled_at ?? '').sort().pop() ?? '';
      const used = r.used_at ?? r.resumed_at ?? r.created_at;
      const settledSinceUse = !lastSettled || lastSettled > used;
      this.prCache.set(id, out);
      const review = !!r.review_json;
      const pr = review ? out[0] : null;
      if (pr?.title) {
        // #88: "Review pdp#879" → the PR's title, with its author for the list's second line.
        if (/^Review \S+#\d+$/.test(r.name)) await this.terminals.rename(id, reviewName(pr.title));
        const ds = parseReviews(r.review_json);
        const authored = ds.map((d) => ({ ...d, author: out.find((x) => x.url === d.pr)?.author || d.author }));
        if (authored.some((d, i) => d.author !== ds[i].author)) this.terminals.setFields(id, { review_json: JSON.stringify(authored) });
        // Its ticket, for the Jira link: the board ticket the PRs are under, else the one the PR title names.
        const key = this.reviewTicket(out.map((x) => x.url)) ?? r.jira_key ?? (hasTeam() ? ticketIn(out.map((x) => x.title ?? '')) : null);
        if (key && key !== r.jira_key) this.terminals.setFields(id, { jira_key: key });
      }
      if (r.owner_type === 'issue' && settledSinceUse && out.length && !r.done && out.every((x) => x.state === 'MERGED' || x.state === 'CLOSED') && (review || out.some((x) => x.state === 'MERGED'))) await this.markDone(id);
      else if (review && out.some((x) => x.state === 'OPEN')) await this.checkRereview(r).catch((e) => this.ctx.log(`session ${r.slug} re-review: ${(e as Error).message}`));
      bus.publish({ type: 'session', terminal: id });
      return out;
    })().finally(() => this.refreshing.delete(id));
    this.refreshing.set(id, p);
    return p;
  }

  private async pollPrs(): Promise<void> {
    for (const r of this.terminals.rows()) {
      if (r.done || !parsePrList(r.prs_json).length) continue;
      try { await this.refreshPrs(r.id); } catch (e) { this.ctx.log(`session ${r.slug} PR refresh: ${(e as Error).message}`); }
    }
  }

  /** A task or review you finished (done = 1): hidden everywhere, wrapping up, then removed. */
  private finishing(r: TerminalRow): boolean { return !!r.done && !r.owner_type && !r.pinned && !/^(pm-pass|walkthrough)-/.test(r.slug); }

  /**
   * Finish (× on Tasks/Reviews, Finish on the session): one action that closes and removes it (21 Dec). Dev work (a brief,
   * PRs or a review) first gets the wrap-up typed in (dev skill, personal layer), hidden meanwhile, and is removed when that
   * turn ends (upkeep removes it once stopped, after a restart too); anything else is removed now. The Claude conversation
   * stays on disk.
   */
  async finish(id: number): Promise<void> {
    const r = this.terminals.row(id);
    if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
    const wrap = !r.owner_type && !r.pinned && r.command !== 'shell' && !r.quick_at && !!(r.note || r.review_json || parsePrList(r.prs_json).length);
    if (!wrap) { await this.terminals.remove(id, { stop: true }); bus.publish({ type: 'session', terminal: id }); return; }
    this.terminals.setFields(id, { done: 1 });
    bus.publish({ type: 'session', terminal: id });
    await this.terminals.send(id, donePrompt());
  }

  /** Done: an issue's session (its fix PR merged), a PM pass, or a task you finished (`finish`). */
  async markDone(id: number): Promise<void> {
    const r = this.terminals.row(id);
    if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
    if (r.done) return;
    this.terminals.setFields(id, { done: 1 });
    if (r.owner_type === 'issue' && r.owner_id != null) {
      // An issue session's fix PR merged: the issue is done, and the issue's own wrap-up (on done) covers the skill.
      const i = this.ctx.store.getIssue(r.owner_id);
      if (i && canTransition(i.state as State, 'done')) { this.ctx.store.transition(i.id, 'done', msg('issue.prMerged')); bus.publish({ type: 'issue', id: i.id }); }
      bus.publish({ type: 'session', terminal: id });
      return;
    }
    bus.publish({ type: 'session', terminal: id });
  }

  /** You opened the session's page. Not while a PM pass runs: it opens pages in the same Chrome to look at them (#96). */
  markOpened(id: number): void {
    if (this.pm?.running() != null) return;
    this.terminals.touch(id);
  }

  // ---------- oncall-console MCP ----------

  async mcp(owner: Owner, tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (tool === 'console_feedback') {
      const title = String(args.title ?? '').trim();
      if (!title) throw new TerminalError(msg('session.titleRequired'));
      const id = this.fileFeedback(owner, title.slice(0, 200), String(args.detail ?? '').slice(0, 4000));
      return id ? `Filed as console feedback #${id}.` : 'Noted.';
    }
    if (tool === 'console_issues') return this.consoleIssues(args.all === true, String(args.match ?? ''));
    const own = (fn: () => unknown) => { try { return fn(); } catch (e) { throw new TerminalError((e as Error).message, (e as { status?: number }).status ?? 400); } };
    // The PM agent reads notes, never writes them.
    if (tool === 'notes_write' && owner.type === 'session' && this.pm?.isPm(owner.id)) throw new TerminalError(msg('session.unknownTool', { tool }), 403);
    if (tool.startsWith('notes_') && this.notes) return own(() => this.notes!.tool(tool, args));
    if (tool.startsWith('brain_') && this.brain) return own(() => this.brain!.tool(`${owner.type}:${owner.id}`, tool, args));
    if ((tool.startsWith('atlas_') || tool === 'secret_run') && this.atlas) {
      const r = owner.type === 'issue' ? this.issueRow(owner.id) : this.terminals.row(owner.id);
      if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
      try { return await this.atlas(`${owner.type}:${owner.id}`, tool, args, r.cwd); } catch (e) { throw new TerminalError((e as Error).message, (e as { status?: number }).status ?? 400); }
    }
    if (tool === 'pm_signals' || tool === 'propose_improvement' || tool === 'mark_done') {
      // mark_done is the PM pass's only: a task is done when he says so or its PRs merge (#90).
      if (owner.type !== 'session' || !this.pm?.isPm(owner.id)) throw new TerminalError(msg('session.unknownTool', { tool }), 404);
      if (tool === 'mark_done') { await this.markDone(owner.id); return 'Marked done.'; }
      return own(() => (tool === 'pm_signals' ? this.pm!.signals() : this.pm!.propose(owner.id, args)));
    }
    if (owner.type === 'session' && tool !== 'propose_reply' && tool !== 'set_status') return this.sessionTool(owner.id, tool, args);
    if (owner.type === 'issue' && tool === 'report_prs') return this.issuePrs(owner.id, args);
    if (owner.type === 'issue' && (tool === 'report_page' || tool === 'report_test')) {
      const row = this.issueRow(owner.id);
      if (!row) throw new TerminalError(msg('terminal.notFound'), 404);
      return this.sessionTool(row.id, tool, args);
    }
    const { store } = this.ctx;
    // `issue` picks any console issue (an incident's members, or issues one cause explains); default: this session's own.
    if (owner.type === 'session' && args.issue == null) throw new TerminalError(msg('session.issueRequired'));
    const targetId = args.issue == null ? owner.id : Number(args.issue);
    const i = Number.isInteger(targetId) ? store.getIssue(targetId) : undefined;
    if (!i) throw new TerminalError(msg('session.issueNotFound', { id: String(args.issue ?? targetId) }), 404);
    delete args.issue;
    const takeover = owner.type === 'session' || (i.id !== owner.id && i.parent_id !== owner.id);
    // Settled or mid-post issues aren't another session's to reopen (a session once reopened a posted FIRE reply, #31).
    if (takeover && ['done', 'approved', 'partial', 'needs_reconciliation'].includes(i.state))
      throw new TerminalError(msg('session.issueClosed', { id: String(i.id), state: i.state, note: i.state_note ?? '' }), 409);
    if (tool === 'propose_reply') {
      const parsed = parseInvestigation('```json\n' + JSON.stringify(args) + '\n```');
      if (!parsed.ok) throw new TerminalError(msg('session.proposalInvalid', { error: parsed.error }));
      const r = normalizeForSource(parsed.value, i.source);
      const to = stateForResult(r);
      const fields = { result_json: JSON.stringify(r), inv_version: i.inv_version + 1, draft_text: r.draft?.text ?? null };
      // The page says what it's blocked on (also above a card that waits on him).
      const note = r.blocker ? `Blocked — ${BLOCKER_LABEL[r.blocker.kind]}: ${r.blocker.detail}` : null;
      if (i.state === to) store.updateIssue(i.id, { ...fields, state_note: note });
      else if (canTransition(i.state as State, to)) store.transition(i.id, to, note, fields);
      else if (canTransition(i.state as State, 'investigating')) { store.transition(i.id, 'investigating', null); store.transition(i.id, to, note, fields); }
      else throw new TerminalError(msg('session.proposalBlocked', { state: i.state }), 409);
      try { await renderPdfs(issueFolder(this.ctx, i.id), this.ctx.log); } catch { /* best effort */ }
      bus.publish({ type: 'issue', id: i.id });
      if (r.draft?.text) this.onDraft(i.id, fields.inv_version, r.draft.text);
      if (takeover) await this.tellOwnSession(owner, i, 'proposed its reply');
      // CHECKOUT-30604/30661: replies posted with no KwikScout record, so nothing was ever graded. Not a wall — the card
      // is shown either way — but the session hears it while it can still record.
      const stage = owner.type === 'issue' && i.source !== 'github' ? this.kwik(owner.id) : null;
      const unrecorded = stage && (stage.stage === 'none' || stage.stage === 'reserved')
        ? ' No KwikScout investigation is recorded in this session yet: record it now (record_investigation, after reserve_investigation if you have none), so the wrap-up can grade it.' : '';
      return (r.draft
        ? `Shown to the user as an approval card (state: ${to}). They approve or edit it there; Workstation posts it${r.draft.attachments?.length ? ' and attaches the files' : ''}. Don't post it yourself.`
        : `Findings saved (state: ${to}). No reply card, since draft is null.`) + unrecorded;
    }
    if (tool === 'set_status') {
      const state = String(args.state) as 'waiting' | 'not_ours' | 'done' | 'joined';
      const note = String(args.note ?? '').slice(0, 300) || null;
      if (!['waiting', 'not_ours', 'done', 'joined'].includes(state)) throw new TerminalError(msg('session.badState'));
      // #84: a repeat alert across days isn't grouped by the collector; the session joins it to the earlier issue.
      if (state === 'joined' && args.incident != null) {
        const t = store.getIssue(Number(args.incident));
        const root = t ? t.parent_id ?? t.id : null;
        if (!root || root === i.id || store.children(i.id).length) throw new TerminalError(msg('incident.badJoin', { id: String(args.incident) }));
        store.setParent(i.id, root);
        i.parent_id = root;
      }
      if (state === 'joined' && !i.parent_id) throw new TerminalError(msg('incident.onlyMembers'));
      // CHECKOUT-30597: "waiting" with only a note left Rajath a bare terminal. Findings go on the page first.
      if (state === 'waiting' && !i.result_json) throw new TerminalError(msg('session.waitNeedsFindings'));
      if (state === 'waiting' && !isBlockerKind(args.blocker)) throw new TerminalError(msg('session.waitNeedsBlocker'));
      if (takeover) await this.tellOwnSession(owner, i, `set it to ${state}`);
      if (state === 'joined') {
        store.forceState(i.id, 'joined', note ?? `Covered by incident #${i.parent_id}`);
        bus.publish({ type: 'issue', id: i.id });
        return `#${i.id} marked as covered by the incident.`;
      }
      if (i.state === state) store.updateIssue(i.id, { state_note: note });
      else if (canTransition(i.state as State, state)) store.transition(i.id, state, note);
      else if (canTransition(i.state as State, 'investigating') && canTransition('investigating', state)) { store.transition(i.id, 'investigating', null); store.transition(i.id, state, note); }
      else throw new TerminalError(msg('session.cantMove', { from: i.state, to: state }), 409);
      bus.publish({ type: 'issue', id: i.id });
      return `Issue marked ${state}.`;
    }
    throw new TerminalError(msg('session.unknownTool', { tool }), 404);
  }

  /** The console's issue list for a session: open ones by default. */
  private consoleIssues(all: boolean, match: string): unknown {
    const OPEN_SKIP = new Set(['done', 'joined']);
    return this.ctx.store.listIssues()
      .filter((i) => all || !OPEN_SKIP.has(i.state))
      .filter((i) => [i.external_id, i.title, i.merchant, i.result_json].some((x) => x?.toLowerCase().includes(match.toLowerCase())))
      .map((i) => {
        const t = this.terminals.rowByOwner('issue', i.id);
        let r: { summary?: string; cause?: string; verdict?: string; recommended_action?: string } = {};
        try { r = i.result_json ? JSON.parse(i.result_json) : {}; } catch { /* no findings */ }
        return {
          id: i.id, key: i.source === 'jira' || i.source === 'github' ? i.external_id : `${i.source} post ${i.external_id}`, title: i.title, state: i.state,
          note: i.state_note, incident: i.parent_id, reply_card_waiting: i.state === 'ready' && !!i.draft_text, session: t ? t.slug : null,
          // what its own session found, so a cause is matched on findings, not on titles
          // (closed ones only with `match`: all of them at once is too large to read, #122)
          findings: r.summary && (match || !OPEN_SKIP.has(i.state)) ? { summary: r.summary, cause: r.cause ?? null, verdict: r.verdict ?? null, action: r.recommended_action ?? null } : null,
          taken_over_by: i.handled_by ? this.terminals.row(i.handled_by)?.slug ?? i.handled_by : null,
        };
      });
  }

  /** Another session settled this issue: one line into the issue's own session (if it's running) so it doesn't post twice. */
  private async tellOwnSession(owner: Owner, i: { id: number; external_id: string; source: string }, what: string): Promise<void> {
    const callerTerminal = owner.type === 'session' ? owner.id : this.terminals.rowByOwner('issue', owner.id)?.id;
    if (callerTerminal != null) this.ctx.store.setHandledBy(i.id, callerTerminal); // the wrap-up goes to the session that did the work
    const own = this.terminals.rowByOwner('issue', i.id);
    if (!own || own.id === callerTerminal) return;
    const by = owner.type === 'session' ? this.terminals.row(owner.id)?.slug ?? `session ${owner.id}` : `issue #${owner.id}'s session`;
    const key = i.source === 'jira' || i.source === 'github' ? i.external_id : `#${i.id}`;
    try {
      await this.terminals.notifyIfRunning(own.id, msg('session.takenOver', { by, key, what }));
    } catch (e) { this.ctx.log(`session ${own.slug}: takeover notice not sent: ${(e as Error).message}`); }
  }

  /** An issue session opened its fix PR(s): shown like a session's, and the issue waits on the review. */
  private async issuePrs(issueId: number, args: Record<string, unknown>): Promise<string> {
    const row = this.issueRow(issueId);
    if (!row) throw new TerminalError(msg('terminal.notFound'), 404);
    const out = await this.sessionTool(row.id, 'report_prs', args);
    const i = this.ctx.store.rootOf(issueId);
    if (i && i.state !== 'waiting' && canTransition(i.state as State, 'waiting')) {
      this.ctx.store.transition(i.id, 'waiting', msg('issue.prOpen'));
      bus.publish({ type: 'issue', id: i.id });
    }
    return `${out} The issue now waits on the review; it closes when the PR merges.`;
  }

  private async sessionTool(id: number, tool: string, args: Record<string, unknown>): Promise<string> {
    const r = this.terminals.row(id);
    if (!r) throw new TerminalError(msg('terminal.notFound'), 404);
    if (tool === 'report_prs') {
      const given = Array.isArray(args.prs) ? args.prs.filter((u): u is string => typeof u === 'string').map((u) => u.trim().replace(/[#?].*$/, '')) : [];
      const bad = given.filter((u) => !PR_URL.test(u));
      if (bad.length || !given.length) throw new TerminalError(msg('session.badPrUrls', { detail: bad.length ? `; not one: ${bad.join(', ')}` : '' }));
      const before = parsePrList(r.prs_json);
      const all = [...new Set([...before, ...given])];
      const role = PR_ROLES.includes(args.role as PrRole) ? args.role as PrRole : null;
      const roles = role ? { ...parseRoles(r.pr_roles_json), ...Object.fromEntries(given.map((u) => [u, role])) } : null;
      // A quick check that opens PRs became dev work: it gets the wrap-up and should be named for the work (HUFT, 21 Dec).
      const grew = !!r.quick_at && !before.length;
      this.terminals.setFields(id, { prs_json: JSON.stringify(all), ...(roles ? { pr_roles_json: JSON.stringify(roles) } : {}), ...(grew ? { quick_at: null } : {}) });
      for (const u of given.filter((x) => !before.includes(x))) openInBrowser(u);
      void this.refreshPrs(id).catch(() => {});
      return `The session page shows ${all.length} PR${all.length === 1 ? '' : 's'} and the new ones opened in the user's browser. Review happens on GitHub; the session stays open until the user finishes it.${grew ? ' This quick check is now dev work: call set_title with what the work is (not the first question), and if the work has a Jira ticket, ask the user for it.' : ''}`;
    }
    if (tool === 'report_stage') {
      const s = stageFrom(args, (team().route ?? []).map((x) => x.name));
      if (!s) throw new TerminalError(msg('session.badStage', { stations: (team().route ?? []).map((x) => x.name).join(', ') || 'none' }));
      // A step only you can do belongs to the latest report: an older station's ask is over once another one reports.
      const stages = Object.fromEntries(Object.entries(parseStages(r.stages_json)).map(([k, v]) => [k, k === s.name ? v : { ...v, needs_you: null, link: null }]));
      const prev = stages[s.name];
      stages[s.name] = { ...s.stage, tested: s.stage.tested || !!prev?.tested, screenshots: s.stage.screenshots.length ? s.stage.screenshots : prev?.screenshots ?? [] };
      this.terminals.setFields(id, { stages_json: JSON.stringify(stages) });
      bus.publish({ type: 'session', terminal: id });
      return `The session page shows ${s.name}${stages[s.name].tested ? ' as tested' : ''}${s.stage.needs_you ? ` and asks the user: ${s.stage.needs_you}` : ''}.`;
    }
    if (tool === 'set_title') {
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 60) : '';
      if (!title) throw new TerminalError(msg('session.titleEmpty'));
      await this.terminals.rename(id, title);
      bus.publish({ type: 'session', terminal: id });
      return 'Title set.';
    }
    if (tool === 'propose_review') {
      const ds = parseReviews(r.review_json);
      if (!ds.length) throw new TerminalError(msg('session.notAReview'));
      // #98: `pr` picks the card; another PR of the ticket gets its own card.
      const pr = typeof args.pr === 'string' && args.pr.trim() ? args.pr.trim() : ds.length === 1 ? ds[0].pr : '';
      if (!prParts(pr)) throw new TerminalError(msg('session.reviewWhichPr'));
      const head = await prHead(pr).catch(() => null);
      const d = draftFrom(pr, args, head);
      if (!d) throw new TerminalError(msg('session.reviewInvalid'));
      const i = ds.findIndex((x) => x.pr === pr);
      // A new proposal on a PR you already reviewed is a follow-up: your posted review is kept as `last`, not forgotten.
      const next = i < 0 ? [...ds, d] : ds.map((x, j) => (j === i ? { ...d, author: x.author, last: x.posted ?? x.last ?? null } : x));
      this.terminals.setFields(id, { review_json: JSON.stringify(next), ...(i < 0 ? { prs_json: JSON.stringify([...parsePrList(r.prs_json), pr]) } : {}) });
      bus.publish({ type: 'session', terminal: id });
      return `The review card shows ${d.findings.length} finding${d.findings.length === 1 ? '' : 's'} and your verdict (${d.verdict}). The user ticks, edits and posts it from the session page; nothing is on GitHub yet.`;
    }
    if (tool === 'report_test') {
      const steps: TestStep[] = (Array.isArray(args.steps) ? args.steps : []).flatMap((x: { name?: unknown; ok?: unknown; note?: unknown }) =>
        typeof x?.name === 'string' ? [{ name: x.name.slice(0, 60), ok: x.ok === true, note: typeof x.note === 'string' ? x.note.slice(0, 300) : null }] : []);
      if (!steps.length) throw new TerminalError(msg('session.testNeedsSteps'));
      const file = (v: unknown) => (typeof v === 'string' && path.isAbsolute(v) ? v : null);
      const run: TestRun = {
        state: steps.every((x) => x.ok) ? 'passed' : 'failed', started_at: parseTest(r.test_json)?.started_at ?? new Date().toISOString(), steps,
        report: file(args.report), gif: file(args.gif), screenshots: (Array.isArray(args.screenshots) ? args.screenshots : []).map(file).filter((x): x is string => !!x),
      };
      this.terminals.setFields(id, { test_json: JSON.stringify(run) });
      bus.publish({ type: 'session', terminal: id });
      return `The session page shows the test as ${run.state} (${steps.length} steps).`;
    }
    if (tool === 'report_page') {
      const url = String(args.url ?? '').trim();
      const title = String(args.title ?? '').trim().slice(0, 200);
      if (!/^https:\/\/\S+$/.test(url) || !title) throw new TerminalError(msg('session.badPage'));
      const pages = [...parsePages(r.pages_json).filter((p) => p.url !== url), { url, title }];
      this.terminals.setFields(id, { pages_json: JSON.stringify(pages) });
      return `My PRs shows ${pages.length} page${pages.length === 1 ? '' : 's'} for this session.`;
    }
    throw new TerminalError(msg('session.unknownTool', { tool }), 404);
  }

  // ---------- upkeep ----------

  /** Queued issues (watcher) waiting for a free slot. */
  kickQueue: () => void = () => {};

  /**
   * Keeps the Mac alive: any Claude session idle past idleStopMinutes stops (finished or not — an issue waiting on Rajath
   * doesn't need its session running), and over maxLive the longest-idle ones (idle ≥ 5 min) stop first. Stopping keeps
   * the conversation; it resumes when he opens or types into it. Never the Maintainer, a gate or a working session.
   */
  async upkeep(): Promise<void> {
    const { idleStopMinutes, maxLive } = this.ctx.config.sessions;
    const views = await this.terminals.list(true);
    const live = views.filter(isLive);
    const lastOf = (v: (typeof views)[number]) => Math.max((v.activity_at ?? 0) * 1000, this.hooks.get(v.id)?.at ?? 0);
    const idle = live.filter((v) => v.claude === 'idle' && !this.launching.has(v.id)).sort((a, b) => lastOf(a) - lastOf(b));
    let alive = live.length;
    const stopped = new Set<number>();
    for (const v of views) {
      const r = this.terminals.row(v.id);
      if (r && this.finishing(r) && !isLive(v)) await this.terminals.remove(v.id).catch((e) => this.ctx.log(`session ${v.tmux}: not removed after wrap-up: ${(e as Error).message}`));
    }
    for (const v of idle) {
      const idleMin = (Date.now() - lastOf(v)) / 60_000;
      const why = idleMin > idleStopMinutes ? `${idleStopMinutes} min idle` : alive >= maxLive && idleMin >= 5 ? `at the ${maxLive}-live-session cap, longest idle first` : null;
      if (!why) continue;
      await this.terminals.stop(v.id);
      stopped.add(v.id);
      alive--;
      this.ctx.log(`session ${v.tmux} stopped (${why}); it resumes when you open or type into it`);
    }
    await this.autoFreshStart(idle.filter((v) => !stopped.has(v.id) && this.terminals.row(v.id) && !this.terminals.row(v.id)!.done), lastOf);
    await this.retryGrades().catch((e) => this.ctx.log(`grade retry: ${(e as Error).message}`));
    this.kickQueue();
  }

  /**
   * An idle session whose conversation got big gets a fresh start with a handoff (10 Dec: long conversations drift
   * through compactions). One at a time; never while it works or waits on a gate.
   */
  private async autoFreshStart(idle: TerminalView[], lastOf: (v: TerminalView) => number): Promise<void> {
    const { autoFreshTokens } = this.ctx.config.sessions;
    if (!autoFreshTokens || this.freshStarting.size) return;
    for (const v of idle) {
      if (v.status === 'stopped' || Date.now() - lastOf(v) < 10 * 60_000) continue;
      const file = this.terminals.transcriptFile(this.terminals.row(v.id)!);
      const tokens = file ? contextTokens(file) : 0;
      if (tokens < autoFreshTokens) continue;
      this.ctx.log(`session ${v.tmux}: ${Math.round(tokens / 1000)}k tokens of context and idle; fresh start with a handoff`);
      void this.freshStart(v.id).catch((e) => this.ctx.log(`auto fresh start ${v.tmux}: ${(e as Error).message}`));
      return;
    }
  }

  /**
   * Memory pressure above green (Machine, every 30 s): stop the longest-idle live session (idle 5+ min) and kill
   * Workstation's own leftover processes. No confirm: both are Workstation's own (design decision, 9 Dec).
   */
  async relieve(left: Leftover[], stopSession = true): Promise<string | null> {
    for (const l of left) await this.killLeftover(l.pid).catch((e) => this.ctx.log(`leftover ${l.pid}: ${(e as Error).message}`));
    if (!stopSession) return null;
    const views = await this.terminals.list(true);
    const lastOf = (v: (typeof views)[number]) => Math.max((v.activity_at ?? 0) * 1000, this.hooks.get(v.id)?.at ?? 0);
    // Sessions he pinned or used in the last hour go last: relief stopped his pinned HUFT task 7 times in a day (PM #30).
    const mine = (x: (typeof views)[number]) => (x.starred_at || Date.now() - Date.parse(x.used_at ?? '') < 3_600_000 ? 1 : 0);
    const v = views.filter((x) => isLive(x) && x.claude === 'idle' && !this.launching.has(x.id) && !this.freshStarting.has(x.id) && Date.now() - lastOf(x) >= 5 * 60_000)
      .sort((a, b) => mine(a) - mine(b) || lastOf(a) - lastOf(b))[0];
    if (!v) return null;
    await this.terminals.stop(v.id);
    this.ctx.log(`session ${v.tmux} stopped (memory pressure ${this.pressure()}, longest idle first); it resumes when you open or type into it`);
    return v.name || v.tmux;
  }

  /**
   * A wrap-up that couldn't grade (CHECKOUT-30651, 2 Dec: KwikScout was still connecting, the session gave up and left
   * the record ungraded). For a done issue whose session still shows the record ungraded 10+ min after the wrap-up was
   * typed, type one line asking it to grade now — at most 3 times, 20 min apart, and only while the session isn't busy.
   */
  async retryGrades(nowMs = Date.now()): Promise<number[]> {
    const { store } = this.ctx;
    const since = new Date(nowMs - 2 * 86_400_000).toISOString();
    const sent: number[] = [];
    let up: boolean | null = null;
    for (const i of store.listIssues()) {
      if (!['done', 'not_ours'].includes(i.state) || i.wrapup_status !== 'in_session' || i.updated_at < since) continue;
      if (nowMs - Date.parse(i.updated_at) < 10 * 60_000) continue;
      const key = `gradeRetry:${i.id}`;
      const prev = store.getMeta<{ n: number; at: number }>(key) ?? { n: 0, at: 0 };
      if (prev.n >= 3 || nowMs - prev.at < 20 * 60_000) continue;
      const k = this.kwik(i.id);
      if (!k || k.stage !== 'recorded' || !k.label) continue;
      const row = this.issueRow(i.id);
      if (!row) continue;
      const v = await this.terminals.get(row.id).catch(() => null);
      if (v && (v.claude === 'working' || v.claude === 'asking')) continue;
      // KwikScout down: hold the nudge (it doesn't count as a try) and send it once the backend answers again.
      if (!(up ??= await kwikscoutReachable(nowMs))) { this.ctx.log(`issue #${i.id}: ${k.label} still ungraded; KwikScout unreachable, holding the grade nudge`); continue; }
      store.setMeta(key, { n: prev.n + 1, at: nowMs });
      // A session whose KwikScout connection failed never gets it back while it runs (CHECKOUT-30718/30725, 4 Dec: three
      // nudges, each "kwik-ops still connecting"). From the second try on, stop it first: the send resumes it, its MCP
      // servers connect again, and the line is typed after terminals.resumeTypeDelaySec.
      if (prev.n >= 1 && v && v.status !== 'stopped') await this.terminals.stop(row.id);
      await this.terminals.send(row.id, msg('issue.gradeRetry', { label: k.label }));
      this.ctx.log(`issue #${i.id}: ${k.label} still ungraded after its wrap-up; asked its session to grade (try ${prev.n + 1}/3)`);
      sent.push(i.id);
    }
    return sent;
  }

  /** Claude sessions alive (not the Maintainer): the queue doesn't start more than maxLive. */
  private async liveSessions(): Promise<number> {
    return (await this.terminals.list(true)).filter(isLive).length;
  }
}
