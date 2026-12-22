// Incidents: one event (a merchant's sale going wrong, a provider outage) arrives as several Jira alerts, #health posts
// and #fire messages. They become ONE incident: the first item is its root (it gets the session), the rest join it.
// A member that needs its own answer (a Jira ticket, a #fire post asking us something) gets its own reply card, which
// the incident's session proposes; chatter (an image, "checking", tags, someone else's guess) is kept as timeline only.
//
// The collector decides membership (it reads the posts); this module applies its decision and a fallback for items it
// didn't link: a post in the same channel, or a Jira alert for the same named merchant, within BURST_MIN minutes of an
// incident item joins it. Pure: the watcher passes the open incidents and inserts the result.
import { team } from './team.ts';
import { canTransition } from './states.ts';
import type { IssueRow, NewItem, Source, Store } from './store.ts';
import { IGNORED } from './wrapup.ts';

export const BURST_MIN = 30;

export interface Incoming extends NewItem {
  ours: boolean;
  reason: string | null;
  /** Collector: an open incident id, a label shared by items of the same new incident in this batch, or null. */
  incident?: number | string | null;
  /** Collector (Slack): this post asks us something that needs its own answer. Jira tickets always do. */
  asks?: boolean;
}

export interface Placed { item: Incoming; parent: number | string | null; state: 'new' | 'not_ours' | 'joined' }

/** Seconds since epoch for a Slack ts or an ISO time; null when unknown. */
export function itemTime(i: { source: Source; external_id: string; created_at?: string | null }): number | null {
  if (i.source !== 'jira' && /^\d{9,11}\.\d+$/.test(i.external_id)) return Number(i.external_id.split('.')[0]);
  const t = i.created_at ? Date.parse(i.created_at) : NaN;
  return Number.isFinite(t) ? t / 1000 : null;
}

const sameMerchant = (a: string | null | undefined, b: string | null | undefined) =>
  !a || !b || a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether an item needs its own answer once it is inside an incident. */
const needsAnswer = (i: Incoming) => i.source === 'jira' || (i.ours && i.asks !== false);

/**
 * Decides, for each new item, which incident it belongs to. `parent` is an existing root id (number), the label of a
 * root created in this same batch (string, resolved by the caller after inserting roots), or null (its own root).
 * Roots come first in the result so the caller can insert them before their members.
 */
export function placeItems(items: Incoming[], open: IssueRow[], members: (rootId: number) => IssueRow[]): Placed[] {
  const sorted = [...items].sort((a, b) => (itemTime(a) ?? Infinity) - (itemTime(b) ?? Infinity));
  const openIds = new Map(open.map((r) => [r.id, r]));
  // Batch labels: the root is the earliest item of the label that is ours (chatter never starts an incident).
  const labelRoot = new Map<string, Incoming>();
  for (const it of sorted) {
    if (typeof it.incident === 'string' && it.ours && !labelRoot.has(it.incident)) labelRoot.set(it.incident, it);
  }
  // Everything an item may burst-join: open incidents' items, then this batch's roots as they are decided.
  type Anchor = { root: number | string; source: Source; t: number; merchant: string | null };
  const anchors: Anchor[] = [];
  for (const r of open) {
    for (const m of [r, ...members(r.id)]) {
      const t = itemTime(m);
      if (t != null) anchors.push({ root: r.id, source: m.source, t, merchant: m.merchant ?? r.merchant });
    }
  }
  const out: Placed[] = [];
  for (const it of sorted) {
    let parent: number | string | null = null;
    if (typeof it.incident === 'number' && openIds.has(it.incident)) parent = it.incident;
    else if (typeof it.incident === 'string' && labelRoot.has(it.incident) && labelRoot.get(it.incident) !== it) parent = it.incident;
    else if (it.incident == null) {
      // Slack: a post in the same channel (merchant unnamed or equal). Jira: an alert for a merchant that already has an
      // incident item from any source — both merchants named and equal (#66: Gouda's "Unable to Claim Inventory" and
      // "Too Many Auto Refunds" 16 min apart became two sessions); it still gets its own reply card.
      const t = itemTime(it);
      const m = it.merchant?.trim().toLowerCase();
      const joins = (a: Anchor) => (it.source === 'jira' ? !!m && a.merchant?.trim().toLowerCase() === m : a.source === it.source && sameMerchant(a.merchant, it.merchant));
      const near = t == null ? [] : anchors.filter((a) => t >= a.t && t - a.t <= BURST_MIN * 60 && joins(a));
      if (near.length) parent = near.reduce((x, y) => (y.t > x.t ? y : x)).root;
    }
    const isLabelRoot = typeof it.incident === 'string' && labelRoot.get(it.incident) === it;
    const state = parent != null ? (needsAnswer(it) ? 'new' : 'joined') : it.ours ? 'new' : 'not_ours';
    out.push({ item: it, parent, state });
    const t = itemTime(it);
    if (t != null && (parent != null || it.ours)) {
      anchors.push({ root: parent ?? (isLabelRoot ? (it.incident as string) : `#${it.source}:${it.external_id}`), source: it.source, t, merchant: it.merchant ?? null });
    }
  }
  // Roots first (they must exist before members point at them).
  return [...out.filter((p) => p.parent == null), ...out.filter((p) => p.parent != null)];
}

/** Slack permalink for a channel post (stored on every #fire / #health item so "Open in Slack" always works). */
export function slackPermalink(channel: string, ts: string): string {
  return `https://${team().slack.workspace}.slack.com/archives/${channel}/p${ts.replace('.', '')}`;
}

/**
 * Ignore: closes the issue here, its Slack posts with it. An open Jira ticket in it is still yours, so it leaves the
 * incident and stands alone (it kept the ignored row in the list, 17 Dec); one already worked on keeps the incident's
 * session (`terminalId`) as its handler.
 */
export function ignoreIncident(store: Store, id: number, terminalId: number | null): void {
  store.transition(id, 'not_ours', IGNORED);
  for (const c of store.children(id)) {
    if (['done', 'not_ours', 'joined', 'approved'].includes(c.state)) continue;
    if (c.source !== 'jira') { if (canTransition(c.state, 'not_ours')) store.transition(c.id, 'not_ours', IGNORED); continue; }
    store.setParent(c.id, null);
    if (c.state !== 'new') store.setHandledBy(c.id, terminalId);
  }
}
