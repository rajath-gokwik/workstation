// Home (M2): only what needs Rajath now, one row per item, newest first; every row opens the page that owns it (a gate
// can also be answered in place). Built from what the owning pages already hold — issues, sessions (gates, PR CI,
// tests, review cards), the review queue's cached rows and Machine's flags — so a row goes as soon as the
// owning page resolves it. Pure: app.ts gathers the inputs.
import type { Gate, TestRun } from './sessions/service.ts';
import type { PrView } from './sessions/prs.ts';
import type { ReviewDraft } from './sessions/review.ts';

export type HomeKind = 'gate' | 'reply' | 'review' | 'ci' | 'test' | 'waiting' | 'machine';
export interface HomeRow { key: string; kind: HomeKind; title: string; sub: string | null; at: string; href: string; terminal: number | null }

export interface HomeIssue { id: number; root: number; key: string; title: string; state: string; state_note: string | null; updated_at: string; /** When the ticket came in: the age the Issues page shows. */ since: string; session: { status: string } | null }
export interface HomeSession {
  id: number; name: string; href: string; pinned: boolean; owner_issue: number | null; done: boolean; status: string; claude: string | null;
  activity_at: number | null;
  /** When its last turn ended (Stop hook), ISO; null after a restart until the next hook event. */
  turn_at: string | null;
  /** The terminal row's last update, ISO: the age of last resort (a stopped session has no activity). */
  updated_at: string;
  gate: Gate | null; prs: PrView[]; test: TestRun | null; reviews: ReviewDraft[];
}
export interface HomeInput { issues: HomeIssue[]; sessions: HomeSession[]; reviewRequests: { url: string; title: string; updated_at: string }[]; machine: { flags: { key: string; text: string; since: string }[] } | null }

const REPLY: Record<string, string> = { ready: 'reply ready', failed: 'investigation failed', partial: 'posting partly failed', needs_reconciliation: 'check what was posted' };
const prName = (url: string) => url.replace(/^https:\/\/github\.com\/[^/]+\//, '').replace('/pull/', ' #');
const gateText = (g: Gate) => {
  const cmd = (g.input as { command?: unknown } | null)?.command;
  return typeof cmd === 'string' ? cmd.split('\n')[0].slice(0, 120) : g.tool.split('__').pop() ?? g.tool;
};

export function homeRows(h: HomeInput): HomeRow[] {
  const rows: HomeRow[] = [];
  // A session's age: when its turn ended, else its last output, else its row's last update (never 1970: #10, 10 Dec).
  const since = (s: HomeSession) => s.turn_at ?? (s.activity_at ? new Date(s.activity_at * 1000).toISOString() : s.updated_at);
  for (const s of h.sessions) {
    // A question is answered on the session page (no terminal: Home's Allow/Deny don't apply to it).
    const q = s.gate?.decision === 'question' ? (s.gate.input as { questions?: { question?: string }[] } | null)?.questions?.[0]?.question ?? 'a question' : null;
    if (s.gate && s.claude === 'asking') rows.push({ key: `gate:${s.id}`, kind: 'gate', title: q ? `${s.name} asks: ${q}` : `${s.name} wants to run ${gateText(s.gate)}`, sub: s.gate.reason || null, at: s.gate.at, href: s.href, terminal: q ? null : s.id });
    if (s.done) continue;
    for (const p of s.prs) if (p.state === 'OPEN' && p.checks.fail > 0) rows.push({ key: `ci:${p.url}`, kind: 'ci', title: `${prName(p.url)} checks failing`, sub: s.name, at: p.checked_at ?? since(s), href: s.href, terminal: s.id });
    if (s.test?.state === 'failed') {
      const step = s.test.steps.findIndex((x) => !x.ok);
      rows.push({ key: `test:${s.id}`, kind: 'test', title: `${s.name}: test failed${step >= 0 ? ` at ${s.test.steps[step].name}` : ''}`, sub: null, at: s.test.started_at, href: s.href, terminal: s.id });
    }
    const ready = s.reviews.filter((d) => d.proposed && !d.posted);
    if (ready.length) rows.push({ key: `review:${s.id}`, kind: 'review', title: `${ready.map((d) => prName(d.pr)).join(', ')}: ${s.reviews.length > 1 ? `${ready.length} of ${s.reviews.length} reviews to post` : 'review ready to post'}`, sub: s.name, at: since(s), href: s.href, terminal: s.id });
    // A task session (or the Maintainer) whose turn ended: it waits for you (issue sessions are covered by their issue's row).
    if (s.owner_issue == null && !s.reviews.length && s.status !== 'stopped' && s.status !== 'exited' && s.claude === 'idle')
      rows.push({ key: `waiting:${s.id}`, kind: 'waiting', title: `${s.pinned ? 'Maintainer' : s.name} is waiting for you`, sub: null, at: since(s), href: s.href, terminal: s.id });
  }
  // Ready reply cards fold into one row (18 of 22 Home rows were reply cards, 10 Dec); the other card states stay one each.
  // One per incident, as Issues lists them: a member's draft is answered from the same card (PM #29).
  const ready = h.issues.filter((i, n, all) => i.state === 'ready' && all.findIndex((j) => j.state === 'ready' && j.root === i.root) === n);
  if (ready.length > 1) {
    const oldest = ready.reduce((a, b) => (a.since < b.since ? a : b));
    rows.push({ key: 'reply:ready', kind: 'reply', title: `${ready.length} replies ready`, sub: `Oldest: ${oldest.key} ${oldest.title}`, at: oldest.since, href: '#/issues', terminal: null });
  }
  for (const i of h.issues) {
    if (i.state === 'ready' && (ready.length > 1 || !ready.includes(i))) continue;
    if (REPLY[i.state]) rows.push({ key: `reply:${i.id}`, kind: 'reply', title: `${i.key} ${REPLY[i.state]}`, sub: i.title, at: i.since, href: `#/issues/${i.root}`, terminal: null });
    // Its session ended a turn without a reply card (or was stopped mid-investigation).
    else if (i.id === i.root && i.state === 'investigating' && (i.session?.status === 'idle' || i.session?.status === 'stopped'))
      rows.push({ key: `waiting:issue:${i.id}`, kind: 'waiting', title: `${i.key} is waiting for you`, sub: i.state_note ?? i.title, at: i.updated_at, href: `#/issues/${i.id}`, terminal: null });
  }
  const reviewing = new Set(h.sessions.flatMap((s) => s.reviews.map((d) => d.pr)));
  // Review requests: one row, one per request only when there's a single one; all open the review queue (#89).
  const asked = h.reviewRequests.filter((r) => !reviewing.has(r.url));
  if (asked.length === 1) rows.push({ key: `review:${asked[0].url}`, kind: 'review', title: `${prName(asked[0].url)}: review requested`, sub: asked[0].title, at: asked[0].updated_at, href: '#/reviews', terminal: null });
  else if (asked.length) rows.push({ key: 'review:requests', kind: 'review', title: `${asked.length} review requests`, sub: asked.map((r) => prName(r.url)).join(', '), at: asked.map((r) => r.updated_at).sort()[0], href: '#/reviews', terminal: null });
  // Machine rows only under memory pressure, at the session cap or with the disk nearly full; the rest stay on Machine.
  for (const f of (h.machine?.flags ?? []).filter((x) => x.key === 'pressure' || x.key === 'cap' || x.key === 'disk')) rows.push({ key: `machine:${f.key}`, kind: 'machine', title: f.text, sub: null, at: f.since, href: '#/machine', terminal: null });
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}
