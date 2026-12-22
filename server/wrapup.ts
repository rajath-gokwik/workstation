// Wrap-up when an incident is closed (its root and every member done): the grade + skill update is typed into the
// incident's Claude Code session, which has the whole story and full tools (it commits to the skill repo itself).
// One per incident per version.
import { bus } from './events.ts';
import type { Ctx } from './runs.ts';
import type { IssueRow } from './store.ts';

/** What a wrap-up request did, for the Retry button. */
export interface WrapupOutcome { sent: boolean; message: string }

/** A Retry within this long of the last send to the same session is not sent again (feedback #34: one prompt, three times). */
export const RESEND_GUARD_MS = 5 * 60_000;

/** Root states that end an issue and trigger its wrap-up. */
export const CLOSED_STATES: readonly string[] = ['done', 'not_ours'];
/** The state note of an issue you ignored (#91): closed with no wrap-up. */
export const IGNORED = 'Ignored by you';
/** Item states that count as settled inside an incident or a handler's batch. */
const SETTLED = ['done', 'joined', 'not_ours'];

export class Wrapup {
  private lastSent = new Map<string, number>();
  /** Set in app.ts: the session's name for messages (terminal id → slug). */
  nameOf: ((terminalId: number) => string | null) | null = null;

  /** Set in app.ts: types the wrap-up prompt into the issue's session; false when it has none. */
  inSession: ((id: number, closedHow: string) => Promise<boolean>) | null = null;
  /** Set in app.ts: types one wrap-up for issues another session took over into that session (handled_by). */
  inHandler: ((terminalId: number, issues: IssueRow[], closedHow: string) => Promise<boolean>) | null = null;

  constructor(private ctx: Ctx) {}

  onTransition(row: IssueRow, from: string): void {
    // not_ours too (#81 follow-up, 6 Dec: four not-ours issues kept recorded investigations ungraded): the session that
    // investigated still grades its record and updates the skill with the routing lesson.
    // An issue you ignored (#91) has nothing to grade or learn from: no wrap-up.
    if (CLOSED_STATES.includes(row.state) && !CLOSED_STATES.includes(from) && row.state_note !== IGNORED) void this.request(row.id, false);
  }

  /** `force` = the Retry button. */
  async request(id: number, force: boolean): Promise<WrapupOutcome> {
    const { store } = this.ctx;
    // One wrap-up per incident, once every item in it is closed (the session grades one record and updates the skill once).
    const i = store.rootOf(id);
    if (!i || !CLOSED_STATES.includes(i.state)) return { sent: false, message: 'Not done yet: the wrap-up runs when it closes.' };
    if (i.handled_by != null) return this.requestHandler(i, force);
    if (store.children(i.id).some((c) => !SETTLED.includes(c.state))) return { sent: false, message: 'Waiting for the rest of the incident to close.' };
    id = i.id;
    if (!force && i.wrapup_version === i.inv_version && i.wrapup_status) return { sent: false, message: 'Already wrapped up.' };
    const recent = this.recent(`issue:${id}`, force);
    if (recent) return recent;
    let sent = false;
    try { sent = !!this.inSession && await this.inSession(id, i.state_note ?? 'closed'); }
    catch (e) { store.setWrapup(id, { status: 'failed', version: i.inv_version, error: (e as Error).message }); bus.publish({ type: 'issue', id }); return { sent: false, message: `Failed: ${(e as Error).message}` }; }
    store.setWrapup(id, sent ? { status: 'in_session', version: i.inv_version, error: null } : { status: 'skipped', version: i.inv_version, error: 'no session to wrap up' });
    bus.publish({ type: 'issue', id });
    if (sent) this.lastSent.set(`issue:${id}`, Date.now());
    return sent ? { sent: true, message: "Sent to the issue's session." } : { sent: false, message: 'No session to wrap up.' };
  }

  /** A Retry right after a send: say so instead of typing the same wrap-up again. */
  private recent(key: string, force: boolean, who = "the issue's session"): WrapupOutcome | null {
    const t = this.lastSent.get(key);
    if (!force || t == null || Date.now() - t >= RESEND_GUARD_MS) return null;
    return { sent: false, message: `Already sent to ${who} ${Math.max(1, Math.round((Date.now() - t) / 1000))} s ago; see that session.` };
  }

  /**
   * A session settling several issues calls set_status one by one; each close used to type its own wrap-up (#35 #39
   * #57: 22 in one batch). A handler's wrap-up waits until it has been quiet this long, then goes once for all of them.
   * 0 = send at once (tests).
   */
  handlerQuietMs = 90_000;
  private pendingHandler = new Map<number, { timer: ReturnType<typeof setTimeout>; trigger: IssueRow }>();

  /** Issues one session took over (one cause behind several): a single wrap-up in that session, once all are closed. */
  private async requestHandler(i: IssueRow, force: boolean): Promise<WrapupOutcome> {
    const t = i.handled_by!;
    const who = this.nameOf?.(t) ?? `session ${t}`;
    if (!force && i.wrapup_status) return { sent: false, message: 'Already wrapped up.' };
    if (force || this.handlerQuietMs <= 0) return this.sendHandler(t, i, force);
    const prev = this.pendingHandler.get(t);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      const p = this.pendingHandler.get(t);
      this.pendingHandler.delete(t);
      if (p) void this.sendHandler(t, this.ctx.store.getIssue(p.trigger.id) ?? p.trigger, false).catch((e) => this.ctx.log(`wrap-up for ${who}: ${(e as Error).message}`));
    }, this.handlerQuietMs);
    timer.unref?.();
    this.pendingHandler.set(t, { timer, trigger: i });
    return { sent: false, message: `Goes to ${who} once, after it has settled everything (${Math.round(this.handlerQuietMs / 1000)} s with no more closes).` };
  }

  private async sendHandler(handler: number, i: IssueRow, force: boolean): Promise<WrapupOutcome> {
    const { store } = this.ctx;
    const who = this.nameOf?.(handler) ?? `session ${handler}`;
    const recent = this.recent(`handler:${handler}`, force, who);
    if (recent) return recent;
    const closed = (x: IssueRow) => SETTLED.includes(x.state);
    // Retry (force) redoes the whole batch this session handled; otherwise the ones not wrapped up yet.
    const group = store.handledBy(handler).filter((x) => x.parent_id == null && (force ? closed(x) : x.id === i.id || !x.wrapup_status));
    if (!group.length) return { sent: false, message: 'Already wrapped up.' };
    const items = group.flatMap((x) => [x, ...store.children(x.id)]);
    if (!items.every(closed)) return { sent: false, message: `Waiting: ${who} handles more issues that are still open.` }; // wrap up once, when the last closes
    let sent = false;
    let error: string | null = null;
    try { sent = !!this.inHandler && await this.inHandler(handler, group, i.state_note ?? 'closed'); }
    catch (e) { error = (e as Error).message; }
    for (const x of group) {
      store.setWrapup(x.id, error ? { status: 'failed', version: x.inv_version, error } : sent ? { status: 'in_session', version: x.inv_version, error: null } : { status: 'skipped', version: x.inv_version, error: 'no session to wrap up' });
      bus.publish({ type: 'issue', id: x.id });
    }
    if (sent) this.lastSent.set(`handler:${handler}`, Date.now());
    return error ? { sent: false, message: `Failed: ${error}` } : sent ? { sent: true, message: `Sent to ${who} for ${group.length} issue${group.length === 1 ? '' : 's'}.` } : { sent: false, message: 'No session to wrap up.' };
  }
}
