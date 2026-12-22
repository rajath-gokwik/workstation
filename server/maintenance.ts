// Holistic maintenance (6 Dec): every fix is incremental, so once in a while the Maintainer steps back over the console
// repo and both skills as a whole — removes redundancy, stale rules and sloppy writing, sweeps ungraded KwikScout
// records and the feedback queue (MAINTENANCE.md is the checklist). This decides when a pass is due and types one line
// into the Maintainer when it is idle; `scripts/maintenance.sh done` records the pass and resets the counters.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { msg } from './messages.ts';
import type { Ctx } from './runs.ts';

export interface MaintenanceConfig {
  /** Off = never types the reminder (status and done still work). */
  enabled: boolean;
  /** A pass is due this many days after the last one, whatever the commit count. */
  everyDays: number;
  /** ...or sooner, after a burst: this many commits across the repos, but not before minDays. */
  commitBurst: number;
  minDays: number;
  /** The Maintainer must have been idle this long before the line is typed. */
  idleMinutes: number;
}

export const DEFAULT_MAINTENANCE: MaintenanceConfig = { enabled: true, everyDays: 14, commitBurst: 60, minDays: 4, idleMinutes: 15 };

/** Recorded by `done`: when the last pass ended and each repo's HEAD then. */
export interface MaintenancePass { at: string; heads: Record<string, string | null> }

export interface MaintenanceStatus {
  due: boolean;
  reason: string;
  last: MaintenancePass | null;
  days: number | null;
  commits: Record<string, number>;
  sentAt: string | null;
  /** Days until a pass is due by time alone (null before the first pass). */
  nextInDays: number | null;
}

const LAST = 'maintenance:last';
const SENT = 'maintenance:sent';

type Git = (dir: string, args: string[]) => string;
const realGit: Git = (dir, args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export class Maintenance {
  private timer: ReturnType<typeof setInterval> | null = null;
  git: Git = realGit;
  /** Set in app.ts: the Maintainer's Claude state and last activity (ms), or null when it isn't running. */
  maintainer: (() => Promise<{ claude: string | null; activityMs: number } | null>) | null = null;
  /** Set in app.ts: types one line into the Maintainer. */
  send: ((line: string) => Promise<void>) | null = null;
  /** Set in app.ts: after a recorded pass, the walkthrough starts (21 Dec: feedback → cleanup → walkthrough). */
  onDone: (() => void) | null = null;

  constructor(private ctx: Ctx, private repos: Record<string, string>, private cfg: MaintenanceConfig = DEFAULT_MAINTENANCE) {}

  private head(dir: string): string | null {
    if (!fs.existsSync(path.join(dir, '.git'))) return null;
    try { return this.git(dir, ['rev-parse', 'HEAD']); } catch { return null; }
  }

  private commitsSince(dir: string, sha: string | null | undefined): number {
    if (!fs.existsSync(path.join(dir, '.git'))) return 0;
    try { return Number(this.git(dir, ['rev-list', '--count', sha ? `${sha}..HEAD` : 'HEAD'])) || 0; } catch { return 0; }
  }

  heads(): Record<string, string | null> {
    return Object.fromEntries(Object.entries(this.repos).map(([name, dir]) => [name, this.head(dir)]));
  }

  status(nowMs = Date.now()): MaintenanceStatus {
    const { store } = this.ctx;
    const last = store.getMeta<MaintenancePass>(LAST);
    // A repo added since the last pass (the team plugin, 10 Dec) counts from when it is first seen, not its whole history.
    const added = last ? Object.keys(this.repos).filter((k) => !(k in last.heads)) : [];
    if (last && added.length) { for (const k of added) last.heads[k] = this.head(this.repos[k]); store.setMeta(LAST, last); }
    const sentAt = store.getMeta<string>(SENT);
    const commits = Object.fromEntries(Object.entries(this.repos).map(([name, dir]) => [name, this.commitsSince(dir, last?.heads[name])]));
    if (!last) return { due: false, reason: 'No pass recorded yet: run scripts/maintenance.sh done after the first one.', last, days: null, commits, sentAt, nextInDays: null };
    const days = (nowMs - Date.parse(last.at)) / 86_400_000;
    const total = Object.values(commits).reduce((a, b) => a + b, 0);
    const due = days >= this.cfg.everyDays || (days >= this.cfg.minDays && total >= this.cfg.commitBurst);
    const reason = due
      ? `${Math.floor(days)} days and ${total} commits since the last pass`
      : `Not due: ${Math.floor(days)} of ${this.cfg.everyDays} days, ${total} of ${this.cfg.commitBurst} commits (after ${this.cfg.minDays} days).`;
    return { due, reason, last, days, commits, sentAt, nextInDays: Math.max(0, Math.ceil(this.cfg.everyDays - days)) };
  }

  /** Records a finished pass: the counters start again from each repo's HEAD now. */
  done(nowMs = Date.now()): MaintenancePass {
    const pass = { at: new Date(nowMs).toISOString(), heads: this.heads() };
    this.ctx.store.setMeta(LAST, pass);
    this.ctx.store.setMeta(SENT, null);
    this.ctx.log(`maintenance pass recorded (${Object.entries(pass.heads).map(([k, v]) => `${k} ${v?.slice(0, 7) ?? '-'}`).join(', ')})`);
    this.onDone?.();
    return pass;
  }

  /** The reminder line (one line: the Maintainer reads MAINTENANCE.md for the rest). */
  line(s: MaintenanceStatus): string {
    const parts = Object.entries(s.commits).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(', ') || 'no commits';
    return msg('maintenance.due', { why: s.reason, commits: parts, since: s.last?.at.slice(0, 10) ?? '?' });
  }

  /**
   * Types the reminder when a pass is due and the Maintainer is idle — once; again only if no pass was recorded 3 days
   * later. Returns true when it typed.
   */
  async tick(nowMs = Date.now()): Promise<boolean> {
    if (!this.cfg.enabled || !this.send || !this.maintainer) return false;
    const m = await this.maintainer();
    if (!m || m.claude !== 'idle' || nowMs - m.activityMs < this.cfg.idleMinutes * 60_000) return false;
    const s = this.status(nowMs);
    if (!s.due) return false;
    if (s.sentAt && nowMs - Date.parse(s.sentAt) < 3 * 86_400_000) return false;
    await this.send(this.line(s));
    this.ctx.store.setMeta(SENT, new Date(nowMs).toISOString());
    this.ctx.log(`maintenance pass due (${s.reason}); reminder typed into the Maintainer`);
    return true;
  }

  /** The Maintainer page's Run maintenance: a pass now, whether or not one is due (it queues behind any current turn). */
  async runNow(nowMs = Date.now()): Promise<void> {
    if (!this.send) throw new Error(msg('maintenance.noMaintainer'));
    await this.send(this.line({ ...this.status(nowMs), reason: 'started by you' }));
    this.ctx.store.setMeta(SENT, new Date(nowMs).toISOString());
    this.ctx.log('maintenance pass started by you; typed into the Maintainer');
  }

  start(everyMs = 30 * 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((e) => this.ctx.log(`maintenance: ${(e as Error).message}`)); }, everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
