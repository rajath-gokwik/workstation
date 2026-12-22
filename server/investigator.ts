// The investigation queue: the watcher queues new items; each one goes to its Claude Code session
// (server/sessions). `busy` = the parallel cap is full; what's left waits until a session frees up.
import type { Ctx } from './runs.ts';
import { guardReason, policyBlock } from './runs.ts';

export type Starter = (id: number, auto: boolean) => Promise<'started' | 'sent' | 'busy'>;

export class Investigator {
  private pending: number[] = [];
  private busy = false;
  private auto = true;
  /** Set in app.ts (sessions.startIssue). */
  starter: Starter | null = null;
  /** Work that queues itself (imported GitHub issues): pulled in on every kick, so the queue survives restarts and
   *  drains as sessions finish, without waiting for a watcher pass. */
  refill: (() => number[]) | null = null;

  constructor(private ctx: Ctx, private onGuard: (reason: string) => void) {}

  isPending(id: number): boolean { return this.pending.includes(id); }
  /** Takes a queued issue out of the queue (Ignore, #91). */
  drop(id: number): void { this.pending = this.pending.filter((x) => x !== id); }

  /** Queue issues; `auto` (watcher) stops at the usage guard and the parallel cap; manual starts don't. */
  enqueue(ids: number[], auto = true): void {
    for (const id of ids) if (!this.isPending(id)) this.pending.push(id);
    void this.drain(auto);
  }

  /** A session slot freed up: start what's waiting. */
  kick(): void {
    const more = (this.refill?.() ?? []).filter((id) => !this.isPending(id));
    if (more.length) { this.pending.push(...more); this.auto = true; }
    if (this.pending.length) void this.drain(this.auto);
  }

  private async drain(auto: boolean): Promise<void> {
    if (this.busy || !this.starter) return;
    this.busy = true;
    this.auto = auto;
    try {
      while (this.pending.length && !this.ctx.shuttingDown) {
        const blocked = policyBlock(this.ctx);
        if (blocked) { this.ctx.log(`investigation refused: ${blocked}`); this.pending = []; break; }
        const guard = auto ? guardReason(this.ctx) : null;
        if (guard) { this.onGuard(guard); this.pending = []; break; }
        const id = this.pending[0];
        let r: 'started' | 'sent' | 'busy';
        try { r = await this.starter(id, auto); } catch (e) { this.ctx.log(`issue ${id}: session didn't start: ${(e as Error).message}`); r = 'started'; }
        if (r === 'busy') break; // stays queued
        this.pending.shift();
      }
    } finally { this.busy = false; }
  }
}
