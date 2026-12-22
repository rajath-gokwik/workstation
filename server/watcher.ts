import { extractLastJson } from './contract.ts';
import { bus } from './events.ts';
import type { Investigator } from './investigator.ts';
import { collectorPrompt } from './prompts.ts';
import { agentRun, guardReason, policyBlock, type Ctx } from './runs.ts';
import { placeItems, slackPermalink, type Incoming } from './incidents.ts';
import { type FeedSource as Source } from './store.ts';
import { channel, jiraKeyRe, jiraUrl, me } from './team.ts';
import { COLLECTOR_FLAGS } from './toolPolicy.ts';
import { openJiraStatuses, reopenJiraStatuses } from './prompts.ts';

export { CLOSED_IN_JIRA } from './states.ts';
import { CLOSED_IN_JIRA } from './states.ts';
/** Console states a ticket leaving the open statuses closes (not 'approved': our own post is mid-flight). */
const CLOSABLE = ['new', 'investigating', 'ready', 'waiting', 'failed', 'partial', 'needs_reconciliation'];
/** States whose session should hear about someone else's comment. */
const IN_PLAY = ['investigating', 'ready', 'waiting', 'failed', 'partial'];
import { Links } from './links.ts';
import { msg } from './messages.ts';

/** A Jira ticket's newest comment, as the collector saw it. */
export interface LastComment { author_id: string | null; author: string | null; created: string; text: string }
export type CollectedItem = Incoming & { status?: string | null; last_comment?: LastComment | null };
/** New activity on a ticket we hold: someone other than Rajath commented since the last check. */
export interface Activity { issueId: number; key: string; comment: LastComment }
export interface Collected { items: CollectedItem[]; errors: { source: string; message: string }[]; notices?: { source: string; message: string }[] }

/** OpsGuard's automatic acknowledgement comment (posted by the DevOps Team account): not activity anyone needs to read. */
export function isBotAck(c: { author?: string | null; text?: string | null }): boolean {
  return /^\s*Alert acknowledged by .+ in OpsGuard\s*$/i.test(c.text ?? '');
}

/** Connector notices (deprecations, warnings) that the collector sometimes reports as errors. */
const NOTICE = /\b(deprecat\w*|not a fetch failure)\b/i;
/** "Nothing new" written up as an error (1 Dec: "No new top-level posts … read returned an empty result"). */
const NOTHING_NEW = /\b(no new|nothing new)\b|\breturned (an )?empty result\b|\bempty result\b/i;
/** A fetch the collector worked around and then completed (1 Dec: a 51k-character Jira result re-run without comments). */
const RECOVERED = /\b(recovered|re-?ran|re-?running|worked around|all \d+ (tickets|posts|items)( \w+)? (listed|covered|returned))\b/i;
/** Words of a real failure: these always stay errors. */
const FAILURE = /\b(unauthori[sz]ed|forbidden|expired|not connected|signed out|401|403|timed? ?out|truncat\w*|incomplete|partial)\b/i;

export const SOURCES: Source[] = ['jira', 'health', 'fire'];
const SLACK_TS = /^\d{9,11}\.\d{1,6}$/;

const s = (v: unknown, max = 2000): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function lastComment(v: unknown): LastComment | null {
  const c = v as Record<string, unknown> | null;
  if (!c || typeof c !== 'object') return null;
  const created = s(c.created, 40);
  if (!created || !Number.isFinite(Date.parse(created))) return null;
  return { author_id: s(c.author_id, 80), author: s(c.author, 80), created, text: s(c.text, 400) ?? '' };
}

/** Validates the collector's JSON. Bad items are dropped; an unreadable payload throws. */
export function parseCollector(text: string): Collected {
  const j = extractLastJson(text) as { items?: unknown; errors?: unknown } | undefined;
  if (!j || typeof j !== 'object' || !Array.isArray(j.items)) throw new Error('collector returned no {items: [...]} JSON');
  const items: CollectedItem[] = [];
  for (const raw of j.items as Record<string, unknown>[]) {
    if (!raw || !SOURCES.includes(raw.source as Source)) continue;
    const source = raw.source as Source;
    const id = s(raw.external_id, 64);
    if (!id || (source === 'jira' ? !jiraKeyRe().test(id) : !SLACK_TS.test(id))) continue;
    const inc = raw.incident;
    items.push({
      source, external_id: id, title: s(raw.title, 200) ?? id,
      url: source === 'jira' ? s(raw.url, 500) ?? jiraUrl(id) : slackPermalink(channel(source).id, id),
      created_at: s(raw.created_at, 40), merchant: s(raw.merchant, 80), raw_excerpt: s(raw.raw_excerpt, 1200),
      ours: source === 'jira' ? true : raw.ours !== false, reason: s(raw.reason, 200),
      incident: typeof inc === 'number' && Number.isInteger(inc) ? inc : typeof inc === 'string' && inc.trim() ? `label:${inc.trim().slice(0, 60)}` : null,
      asks: source === 'jira' ? true : raw.asks !== false,
      ...(source === 'jira' ? { status: s(raw.status, 60), last_comment: lastComment(raw.last_comment) } : {}),
    });
  }
  const reported = Array.isArray(j.errors)
    ? (j.errors as Record<string, unknown>[]).filter((e) => e && s(e.message)).map((e) => ({ source: s(e.source, 20) ?? 'unknown', message: s(e.message, 500)! }))
    : [];
  // A notice from a source that still returned items didn't stop the fetch: log it, don't pause the watcher.
  // Same for "nothing new" and for a fetch the collector recovered from — unless the text names a real failure.
  const isNotice = (e: { source: string; message: string }) => {
    const got = items.some((i) => i.source === e.source);
    if (NOTICE.test(e.message) && got) return true;
    if (FAILURE.test(e.message)) return false;
    return NOTHING_NEW.test(e.message) || (got && RECOVERED.test(e.message));
  };
  return { items, errors: reported.filter((e) => !isNotice(e)), notices: reported.filter(isNotice) };
}

/** Keeps only the items and errors of the sources this check fetched (a stray item from another is dropped). */
export function onlySources(c: Collected, sources: Source[]): Collected {
  const keep = (x: string) => sources.includes(x as Source);
  return { ...c, items: c.items.filter((i) => keep(i.source)), errors: c.errors.filter((e) => keep(e.source) || !SOURCES.includes(e.source as Source)) };
}

/** Compares Slack timestamps exactly (doubles lose the microseconds). */
export function cmpTs(a: string, b: string): number {
  const [ai, af = ''] = a.split('.');
  const [bi, bf = ''] = b.split('.');
  const d = Number(ai) - Number(bi);
  return d !== 0 ? Math.sign(d) : af.padEnd(6, '0').localeCompare(bf.padEnd(6, '0'));
}

function slackOldest(cursor: string | null, lookbackHours: number): string {
  return cursor ?? `${Math.floor(Date.now() / 1000 - lookbackHours * 3600)}.000000`;
}

export class Watcher {
  on = false;
  banner: string | null = null;
  ticking = false;
  /** What the running check reads: feed sources plus imported links as "link:<id>" (all, except for a Refresh of some). */
  tickingSources: string[] = [];
  /** Imported GitHub links, re-read on every check that includes them (gh only, no Claude run). */
  readonly links: Links;
  private retriedPending = false;
  lastTickAt: string | null = null;
  nextTickAt: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Runs after every tick (e.g. wrap-ups that were held back by the usage guard). */
  onTick: (() => void) | null = null;

  constructor(private ctx: Ctx, private investigator: Investigator) { this.links = new Links(ctx); }

  private get intervalMs(): number { return this.ctx.config.watcher.intervalMinutes * 60_000; }

  setOn(on: boolean): void {
    this.on = on;
    if (on) {
      this.banner = null;
      const stale = !this.lastTickAt || Date.now() - Date.parse(this.lastTickAt) >= this.intervalMs;
      if (stale) void this.tick('catch-up'); else this.schedule();
    } else this.clearTimer();
    bus.publish({ type: 'status' });
  }

  pause(reason: string): void {
    this.on = false;
    this.banner = reason;
    this.clearTimer();
    this.ctx.log(`watcher paused: ${reason}`);
    bus.publish({ type: 'status' });
  }

  stop(): void { this.clearTimer(); }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextTickAt = null;
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.on) return;
    this.nextTickAt = new Date(Date.now() + this.intervalMs).toISOString();
    this.timer = setTimeout(() => void this.tick('timer'), this.intervalMs);
  }

  /** One collector pass + bounded investigation start. "Refresh" calls this regardless of the switch. */
  async tick(reason: string, only?: string[]): Promise<{ ok: boolean; added: number; error?: string }> {
    const sources = SOURCES.filter((x) => !only?.length || only.includes(x));
    // Links: every saved one on a full check; only the picked ones ("link:<id>") on a Refresh of some.
    const linkIds = only?.length ? only.filter((x) => /^link:\d+$/.test(x)).map((x) => Number(x.slice(5))) : this.ctx.store.links().map((l) => l.id);
    if (this.ticking) return { ok: false, added: 0, error: 'a check is already running' };
    const blocked = policyBlock(this.ctx);
    if (blocked) { this.pause(blocked); return { ok: false, added: 0, error: blocked }; }
    const guard = guardReason(this.ctx);
    if (guard) { this.pause(guard); return { ok: false, added: 0, error: guard }; }
    this.ticking = true;
    this.tickingSources = [...sources, ...linkIds.map((id) => `link:${id}`)];
    bus.publish({ type: 'status' });
    const { store, config } = this.ctx;
    const started = new Date();
    try {
      let linkAdded = 0;
      if (linkIds.length) {
        const r = await this.links.syncAll(linkIds);
        linkAdded = r.added;
        for (const e of r.errors) this.ctx.log(`tick (${reason}): GitHub link failed (kept on the link, watcher not paused): ${e}`);
      }
      if (linkAdded) this.investigator.kick();
      if (!sources.length) return { ok: true, added: linkAdded };
      const oldest = {
        health: slackOldest(store.getCursor('health').cursor, config.watcher.slackInitialLookbackHours),
        fire: slackOldest(store.getCursor('fire').cursor, config.watcher.slackInitialLookbackHours),
      };
      const res = await agentRun(this.ctx, {
        kind: 'collector', prompt: collectorPrompt({ sources, slackOldest: oldest, open: store.openIncidents().map((o) => ({
          id: o.id, source: o.source, key: o.source === 'jira' ? o.external_id : `${o.source} ${o.external_id}`, merchant: o.merchant, title: o.title, created: o.created_at, state: o.state,
        })) }),
        limits: config.runs.collector, tools: COLLECTOR_FLAGS,
      });
      if (!res.ok && !res.text) { this.pause(`Collector failed: ${res.error}. Check that \`claude\` is signed in, then turn the watcher back on.`); return { ok: false, added: 0, error: res.error ?? 'failed' }; }

      // Connector state from the init event is more reliable than the model's own error report.
      // "pending" = still connecting at init (claude.ai connectors load asynchronously) — not a sign-out.
      const connectorDown = (['claude.ai Atlassian', 'claude.ai Slack'] as const)
        .filter((n) => res.mcpServers[n] && res.mcpServers[n] !== 'connected' && res.mcpServers[n] !== 'pending')
        .map((n) => `${n} is ${res.mcpServers[n]}`);
      const connectorPending = (['claude.ai Atlassian', 'claude.ai Slack'] as const).some((n) => res.mcpServers[n] === 'pending');

      let collected: Collected;
      try { collected = parseCollector(res.text); } catch (e) {
        if (connectorDown.length) { this.pause(`${connectorDown.join('; ')} — run /mcp in Claude Code, then turn the watcher back on.`); return { ok: false, added: 0, error: connectorDown.join('; ') }; }
        this.pause(`Collector output unreadable: ${(e as Error).message}`);
        return { ok: false, added: 0, error: (e as Error).message };
      }
      for (const d of connectorDown) {
        const src = (d.startsWith('claude.ai Slack') ? ['health', 'fire'] : ['jira']).filter((x) => sources.includes(x as Source));
        for (const x of src) if (!collected.errors.some((e) => e.source === x)) collected.errors.push({ source: x, message: d });
      }
      for (const n of collected.notices ?? []) this.ctx.log(`tick (${reason}): ${n.source} notice (not a failure): ${n.message}`);
      const added = this.ingest(collected, started, oldest, sources) + linkAdded;
      if (sources.length === SOURCES.length) this.lastTickAt = new Date().toISOString();
      this.ctx.log(`tick (${reason}${sources.length < SOURCES.length ? `, only ${sources.join('+')}` : ''}): ${collected.items.length} items, ${added} new, ${collected.errors.length} source errors`);

      if (collected.errors.length && connectorPending && !this.retriedPending) {
        // A connector was still connecting when the run started — retry once shortly instead of pausing.
        this.retriedPending = true;
        this.ctx.log(`tick (${reason}): connector still connecting; retrying in 20s`);
        setTimeout(() => void this.tick('retry-after-pending', sources), 20_000);
      } else if (collected.errors.length) {
        this.retriedPending = false;
        const e = collected.errors.map((x) => `${x.source}: ${x.message}`).join('; ');
        this.pause(`A source fetch failed — ${e}. If a connector signed out, run /mcp in Claude Code, then turn the watcher back on.`);
      } else {
        this.retriedPending = false;
        if (this.on) this.schedule();
      }

      for (const id of this.staleWaits()) {
        try { this.onStaleWait?.(id); } catch (e) { this.ctx.log(`stale wait #${id}: ${(e as Error).message}`); }
      }
      const queued = store.queuedIssues(config.watcher.maxNewInvestigationsPerTick).map((i) => i.id);
      this.investigator.enqueue(queued, true);
      return { ok: true, added };
    } finally {
      this.ticking = false;
      this.tickingSources = [];
      try { this.onTick?.(); } catch (e) { this.ctx.log(`after-tick hook failed: ${(e as Error).message}`); }
      if (this.on && !this.timer) this.schedule();
      bus.publish({ type: 'status' });
    }
  }

  /**
   * "Closed in Jira": an open issue whose ticket left the oncall filter is done. `stillOpen` says per key: true = open,
   * false = left, null = not known this time (kept).
   */
  private closeLeft(stillOpen: (key: string) => boolean | null): number {
    const { store } = this.ctx;
    let closed = 0;
    for (const iss of store.listIssues()) {
      if (iss.source !== 'jira' || stillOpen(iss.external_id) !== false) continue;
      if (!CLOSABLE.includes(iss.state)) continue; // 'approved' = our own post is running: the executor settles it
      // #80: an unposted reply card (often a correction) must not vanish with the ticket. The issue stays ready and its
      // session decides — post it, or set_status done with what happened — once per card version.
      if (iss.state === 'ready' && iss.draft_text) {
        const key = `leftWithCard:${iss.id}`;
        if (store.getMeta<number>(key) === iss.inv_version || this.telling.has(iss.id)) continue;
        const v = iss.inv_version; // recorded only once the session got it: a busy start (memory pressure) asks again next check
        this.telling.add(iss.id); // one refresh runs two checks (status sync + tick): don't send it twice
        void Promise.resolve(this.onLeftWithCard?.(iss.id)).then((ok) => { if (ok) store.setMeta(key, v); }, (e) => this.ctx.log(`left-filter card notice #${iss.id}: ${(e as Error).message}`))
          .finally(() => this.telling.delete(iss.id));
        continue;
      }
      try { store.transition(iss.id, 'done', CLOSED_IN_JIRA); bus.publish({ type: 'issue', id: iss.id }); closed++; } catch { /* transition not allowed from this state */ }
    }
    return closed;
  }

  /**
   * With the watcher off (PM #15): read the status of every open Jira issue (one Jira search per 50 keys) and apply the
   * same close rule. A key Jira didn't return stays as it is.
   */
  async syncJiraStatuses(read: (jql: string) => Promise<{ key: string; status: string; last_comment?: LastComment | null }[]>): Promise<number> {
    const { store } = this.ctx;
    const keys = store.listIssues().filter((i) => i.source === 'jira' && CLOSABLE.includes(i.state)).map((i) => i.external_id);
    const status = new Map<string, string>();
    const comments: { external_id: string; last_comment?: LastComment | null }[] = [];
    for (let i = 0; i < keys.length; i += 50) for (const t of await read(`key in (${keys.slice(i, i + 50).join(',')})`)) { status.set(t.key, t.status); comments.push({ external_id: t.key, last_comment: t.last_comment }); }
    for (const [key, s] of status) { const iss = store.findIssue('jira', key); if (iss && s && iss.jira_status !== s) store.setJiraStatus(iss.id, s); }
    const closed = this.closeLeft((k) => (status.has(k) ? openJiraStatuses().includes(status.get(k)!) : null));
    this.noticeComments(comments, new Set()); // someone's reply since the draft reaches its session before Approve (PM #23)
    if (closed) this.ctx.log(`Jira status check: ${closed} issue${closed === 1 ? '' : 's'} closed in Jira`);
    return closed;
  }

  /** A ticket we had closed was reopened in Jira (set by the sessions wiring: reopens the issue in its session). */
  onReopened: ((r: { issueId: number; key: string; status: string }) => void) | null = null;

  /** Records each ticket's status; a done issue whose ticket moved INTO Re-Open/Reopened since the last check reopens. */
  private noticeReopened(items: CollectedItem[]): void {
    const { store } = this.ctx;
    for (const it of items) {
      const iss = store.findIssue('jira', it.external_id);
      if (!iss || !it.status) continue;
      const before = iss.jira_status;
      if (before !== it.status) store.setJiraStatus(iss.id, it.status);
      const reopen = reopenJiraStatuses();
      const moved = reopen.includes(it.status) && !reopen.includes(before ?? '');
      if (!moved || iss.state !== 'done') continue;
      try { this.onReopened?.({ issueId: iss.id, key: it.external_id, status: it.status }); } catch (e) { this.ctx.log(`reopen notice failed: ${(e as Error).message}`); }
    }
  }

  /** When the issue's session first started (it read the ticket then); set by the sessions wiring. */
  sessionStartedAt: ((issueId: number) => string | null) | null = null;

  /** Someone else commented on a ticket we hold (set by the sessions wiring: types one line into its session). */
  onActivity: ((a: Activity) => void) | null = null;

  /**
   * New comments: the first sighting of a ticket only records its last comment; afterwards a newer comment by anyone
   * but the user (our own posts are theirs) on an issue still in play goes to its session to assess (and maybe re-propose).
   */
  private noticeComments(items: Pick<CollectedItem, 'external_id' | 'last_comment'>[], fresh: Set<string>): void {
    const { store } = this.ctx;
    for (const it of items) {
      const lc = it.last_comment;
      const iss = store.findIssue('jira', it.external_id);
      if (!lc || !iss) continue;
      const seen = iss.last_comment_at;
      if (seen && Date.parse(lc.created) <= Date.parse(seen)) continue;
      store.setLastCommentAt(iss.id, lc.created);
      if (!seen || fresh.has(it.external_id) || lc.author_id === me().jiraAccountId) continue;
      if (!IN_PLAY.includes(iss.state)) continue;
      if (isBotAck(lc)) continue; // "Alert acknowledged by … in OpsGuard": nothing to assess (#62)
      // The same comment once only (#67: delivered twice), and never one from before the session read the ticket (#62).
      const started = this.sessionStartedAt?.(iss.id);
      if (started && Date.parse(lc.created) <= Date.parse(started)) continue;
      const k = `${lc.author_id ?? lc.author ?? ''}|${Date.parse(lc.created)}|${(lc.text ?? '').slice(0, 80)}`;
      const sent = store.getMeta<string[]>(`activity:${iss.id}`) ?? [];
      if (sent.includes(k)) continue;
      store.setMeta(`activity:${iss.id}`, [...sent, k].slice(-30));
      try { this.onActivity?.({ issueId: iss.id, key: it.external_id, comment: lc }); } catch (e) { this.ctx.log(`activity notice failed: ${(e as Error).message}`); }
    }
  }

  /** A new member joined an existing incident (the incident's session is told; set by the sessions wiring). */
  onJoined: ((rootId: number, memberId: number) => void) | null = null;

  /** Waiting issues with no real blocker (set by the sessions wiring: their session re-checks). */
  onStaleWait: ((issueId: number) => void) | null = null;
  /** Set in sessions/routes.ts: a ticket left the open filter while its reply card was still unposted (#80). */
  onLeftWithCard: ((issueId: number) => Promise<boolean>) | null = null;
  private telling = new Set<number>();

  /**
   * Waiting issues whose findings say "wait" with no recorded blocker (proposed before 2 Dec's rule, e.g. "assigned to
   * Sathwik"). Our own open fix PR is a real wait. Each refresh sends them back to their session.
   */
  staleWaits(): number[] {
    const prOpen = msg('issue.prOpen');
    return this.ctx.store.listIssues().filter((i) => {
      if (i.state !== 'waiting' || i.parent_id != null || i.state_note === prOpen || !i.result_json) return false;
      try {
        const r = JSON.parse(i.result_json) as { recommended_action?: string; blocker?: unknown };
        return r.recommended_action === 'wait' && !r.blocker;
      } catch { return false; }
    }).map((i) => i.id);
  }

  /**
   * Dedupe-inserts items, grouping them into incidents (incidents.ts), and advances cursors for sources that fetched
   * cleanly. Items already known (same Jira key / Slack ts) are left as they are.
   */
  ingest(c: Collected, tickStart: Date, oldest: { health: string; fire: string }, sources: Source[] = SOURCES): number {
    const { store } = this.ctx;
    c = onlySources(c, sources);
    let added = 0;
    const fresh = c.items.filter((it) => !store.findIssue(it.source, it.external_id));
    const placed = placeItems(fresh, store.openIncidents(), (id) => store.children(id));
    const roots = new Map<string, number>(); // batch label / "#source:ts" → the root inserted for it
    const joined: [number, number][] = [];
    const freshIds: string[] = [];
    for (const p of placed) {
      const it = p.item;
      const parent = typeof p.parent === 'number' ? p.parent : p.parent != null ? roots.get(p.parent) ?? null : null;
      const note = p.state === 'not_ours' ? (it.reason ?? 'Not checkout 1.0') : p.state === 'joined' ? `Part of incident #${parent}` : null;
      const id = store.insertIssue({ ...it, parent_id: parent }, parent == null && p.state === 'joined' ? 'not_ours' : p.state, note);
      if (id == null) continue;
      added++;
      freshIds.push(it.external_id);
      bus.publish({ type: 'issue', id });
      if (p.parent == null) {
        roots.set(`#${it.source}:${it.external_id}`, id);
        if (typeof it.incident === 'string') roots.set(it.incident, id);
      } else if (parent != null && typeof p.parent === 'number') joined.push([parent, id]);
    }
    for (const [root, id] of joined) { try { this.onJoined?.(root, id); } catch (e) { this.ctx.log(`incident join notice failed: ${(e as Error).message}`); } }
    // A source this check didn't fetch counts as failed: its cursor stays, and no ticket "left the filter" for it.
    const failed = new Set([...c.errors.map((e) => e.source), ...SOURCES.filter((x) => !sources.includes(x))]);
    if (!failed.has('jira')) {
      store.setCursor('jira', tickStart.toISOString());
      // The collector returns the whole open oncall filter (the team's openStatuses): a known ticket
      // missing from it — or reported in another status — was closed or moved on in Jira, by anyone.
      const jiraItems = (c.items as CollectedItem[]).filter((i) => i.source === 'jira');
      const open = new Set(jiraItems.filter((i) => !i.status || openJiraStatuses().includes(i.status)).map((i) => i.external_id));
      this.closeLeft((key) => open.has(key));
      this.noticeReopened(jiraItems.filter((i) => open.has(i.external_id)));
      this.noticeComments(jiraItems.filter((i) => open.has(i.external_id)), new Set(freshIds));
    }
    for (const src of ['health', 'fire'] as const) {
      if (failed.has(src)) continue;
      const maxTs = c.items.filter((i) => i.source === src).map((i) => i.external_id)
        .reduce((m, ts) => (cmpTs(ts, m) > 0 ? ts : m), oldest[src]);
      store.setCursor(src, maxTs);
    }
    return added;
  }
}
