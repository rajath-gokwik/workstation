// My PRs + the review queue (10 Dec, design/prs-reviews; split 10 Dec, #89): two lists.
//  - My PRs: open PRs I created, from GitHub (CI + review state per PR).
//  - Reviews: the open sprint's Code Review tickets assigned to me (Jira, read by a small headless run, `readBoard`),
//    plus PRs or ticket keys I add by hand. Each ticket's PRs are found by its key in PR titles/bodies (gh search) or
//    linked by hand; each row shows the dev, the dev's PR state and my review session.
// The last snapshot is kept in meta, so the page shows rows at once after a restart; a read runs in the background.
import { msg } from './messages.ts';
import { hasTeam, team, ticketIn } from './team.ts';
import { parsePrList, readPr, PR_URL, type PrView } from './sessions/prs.ts';
import { ghExec } from './github.ts';
import { parseReviews } from './sessions/review.ts';
import type { TerminalRow } from './terminals/service.ts';
import { adfText } from './executor.ts';
import type { LastComment } from './watcher.ts';

export interface Page { url: string; title: string }
export const parsePages = (json: string | null): Page[] => {
  try { const a = JSON.parse(json ?? '[]'); return Array.isArray(a) ? a.filter((p): p is Page => typeof p?.url === 'string') : []; } catch { return []; }
};

export interface Pr {
  url: string; repo: string; number: number; title: string; author: string; draft: boolean; updated_at: string;
  checks: PrView['checks'] | null; review: string | null; you?: PrView['you'];
}
/** `prs`: GitHub PR links in the ticket's description or comments (devs paste them there). */
/** The ticket's Fix version: the release it is planned for. */
export interface Release { name: string; date: string | null; released: boolean }
export interface Ticket { key: string; summary: string; reporter: string; status: string; prs?: string[]; last_comment?: LastComment | null; release?: Release | null }
export interface ReviewRow {
  /** Ticket key, or null for a PR added without a ticket. */
  key: string | null; title: string; dev: string; status: string | null; prs: Pr[];
  /** The ticket's Fix version (release), when Jira has one. */
  release?: Release | null;
  /** The ticket's PRs that are yours (they are under My PRs, not reviewed here). */
  own: number;
  /** Added by hand (removable): the ticket key or PR URL as added. */
  added: string | null;
  session: { id: number; name: string; review: 'none' | 'proposed' | 'posted'; verdict: string | null; followUp?: boolean; toPost?: number; total?: number } | null;
}
export interface PrsData { mine: (Pr & { session: { id: number; name: string; pages: Page[] } | null })[]; reviews: ReviewRow[]; read_at: string | null; board_error: string | null }

interface Hit { url: string; title: string; state: string; isDraft: boolean; updatedAt: string; number: number; repository: { name: string }; author?: { login?: string } }
const FIELDS = 'url,title,state,isDraft,updatedAt,number,repository,author';

async function search(args: string[]): Promise<Hit[]> {
  const r = await ghExec(['search', 'prs', ...args, '--json', FIELDS, '--limit', '100']);
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n')[0] || 'gh search failed');
  return JSON.parse(r.stdout) as Hit[];
}

/** The team's GitHub org as a gh search flag; every org you can see before Setup. */
const ownerFlag = (): string[] => (hasTeam() ? [`--owner=${team().github.org}`] : []);

const toPr = (h: Hit): Pr => ({ url: h.url, repo: h.repository.name, number: h.number, title: h.title, author: h.author?.login ?? '', draft: h.isDraft, updated_at: h.updatedAt, checks: null, review: null });
export const TICKET = /^[A-Z][A-Z0-9]+-\d+$/;

/**
 * One board read, retried once after `waitMs` when the run never called the Jira search (PM #18: the Atlassian connector
 * was still connecting after a restart; the run ended in one turn with no tool call). A search that ran and failed isn't retried.
 */
export async function readWithRetry(once: () => Promise<{ out: Ticket[] | null; called: boolean; error?: string | null }>, waitMs = 30_000): Promise<Ticket[]> {
  let r = await once();
  if (!r.out && !r.called) { await new Promise((ok) => setTimeout(ok, waitMs)); r = await once(); }
  if (!r.out) throw new Error(r.error ?? 'Jira search returned nothing readable');
  return r.out;
}

/** What I added by hand: ticket keys and PR URLs; `links` ties a ticket to a PR found nowhere else. */
interface Manual { added: string[]; links: Record<string, string[]> }
interface Snapshot { at: string; mine: Pr[]; tickets: Ticket[]; prsByKey: Record<string, Pr[]>; addedPrs: Pr[]; board_error: string | null }
export interface MetaStore { getMeta<T>(k: string): T | undefined | null; setMeta(k: string, v: unknown): void }

const SNAP = 'prs:snapshot';
const MANUAL = 'prs:manual';

/**
 * JQL for the review list: the open sprint's review column, assigned to me (the team hands a ticket to its reviewer
 * when it moves to Code Review, 10 Dec), plus tickets I added. The search runs as me, so currentUser() is me.
 */
export function reviewJql(keys: string[]): string {
  const t = team().jira;
  const board = `project = ${t.project} AND sprint in openSprints() AND status = "${t.reviewStatus ?? 'Code Review'}" AND assignee = currentUser()`;
  return keys.length ? `(${board}) OR key in (${keys.join(', ')})` : board;
}

export class PrsPage {
  private running: Promise<void> | null = null;
  /** Set in app.ts: reads tickets for a JQL (a headless run with one Jira search tool). */
  readBoard: ((jql: string, fields?: string[]) => Promise<Ticket[]>) | null = null;

  constructor(private store: MetaStore, private sessions: () => TerminalRow[], private livePrs: (t: TerminalRow) => PrView[] = () => []) {}

  private manual(): Manual { return this.store.getMeta<Manual>(MANUAL) ?? { added: [], links: {} }; }
  private snap(): Snapshot | null { return this.store.getMeta<Snapshot>(SNAP) ?? null; }

  /** Milliseconds since the last read (Infinity before the first). */
  age(now = Date.now()): number { const s = this.snap(); return s ? now - Date.parse(s.at) : Infinity; }

  /** The snapshot now; a read starts in the background when it is older than `maxAgeMs` (or forced). */
  data(force = false, maxAgeMs = 10 * 60_000): PrsData {
    // A failed read leaves the snapshot old: wait maxAge from the last try too, or every poll starts a board run.
    if (force || (this.age() > maxAgeMs && Date.now() - this.tried > maxAgeMs)) void this.refresh().catch(() => {});
    return this.view();
  }

  /** One read at a time; callers share it. */
  /** The last read's GitHub failure, if it failed (the snapshot stays as it was). */
  error: string | null = null;
  private tried = 0;
  refresh(): Promise<void> {
    if (!this.running) this.tried = Date.now();
    this.running ??= this.read().then(() => { this.error = null; }, (e: Error) => { this.error = e.message; throw e; }).finally(() => { this.running = null; });
    return this.running;
  }
  get reading(): boolean { return this.running !== null; }

  add(raw: unknown): void {
    const ref = String(raw ?? '').trim().replace(/[#?].*$/, '');
    const key = /^\d+$/.test(ref) && hasTeam() ? `${team().jira.project}-${ref}` : ref.toUpperCase();
    const value = PR_URL.test(ref) ? ref : TICKET.test(key) ? key : null;
    if (!value) throw new Error(msg('prs.badRef'));
    const m = this.manual();
    if (!m.added.includes(value)) this.store.setMeta(MANUAL, { ...m, added: [...m.added, value] });
  }

  remove(ref: string): void {
    const m = this.manual();
    this.store.setMeta(MANUAL, { ...m, added: m.added.filter((x) => x !== ref) });
  }

  link(key: string, url: string): void {
    if (!TICKET.test(key) || !PR_URL.test(url)) throw new Error(msg('prs.badLink'));
    const m = this.manual();
    this.store.setMeta(MANUAL, { ...m, links: { ...m.links, [key]: [...new Set([...(m.links[key] ?? []), url])] } });
  }

  private async read(): Promise<void> {
    const m = this.manual();
    const prev = this.snap();
    // Open review sessions' tickets too, so their rows get the ticket's status and release.
    const keys = [...new Set([...m.added.filter((x) => TICKET.test(x)), ...this.sessions().filter((t) => !t.done && t.review_json && t.jira_key).map((t) => t.jira_key!)])];
    // allSettled: a fast gh failure must not end the read while its board run is still going.
    const [mineR, boardR] = await Promise.allSettled([
      search(['--author=@me', ...ownerFlag(), '--state=open', `--updated=>=${new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)}`]),
      this.readBoard ? this.readBoard(reviewJql(keys)).then((t) => ({ t, e: null }), (e: Error) => ({ t: null, e: e.message })) : Promise.resolve({ t: [] as Ticket[], e: null }),
    ]);
    if (mineR.status === 'rejected') throw mineR.reason;
    const [mineHits, board] = [mineR.value, (boardR as PromiseFulfilledResult<{ t: Ticket[] | null; e: string | null }>).value];
    const tickets = board.t ?? prev?.tickets ?? [];
    // Each ticket's open PRs: its key in a PR title or body, plus PRs linked by hand.
    const prsByKey: Record<string, Pr[]> = {};
    for (let i = 0; i < tickets.length; i += 5) {
      await Promise.all(tickets.slice(i, i + 5).map(async (t) => {
        const hits = await search([t.key, ...ownerFlag(), '--state=open']).catch(() => [] as Hit[]);
        prsByKey[t.key] = hits.map(toPr);
      }));
    }
    // PRs tied to a ticket by hand (Link PR) or by a link in its description or comments.
    const links: Record<string, string[]> = { ...m.links };
    for (const t of tickets) links[t.key] = [...new Set([...(links[t.key] ?? []), ...(t.prs ?? [])])];
    const wanted = [...new Set([...m.added.filter((x) => PR_URL.test(x)), ...Object.values(links).flat()])];
    const linked = new Map<string, Pr>();
    for (const url of wanted) {
      const v = await readPr(url);
      if (v.error || v.state !== 'OPEN') continue; // merged, closed or unreadable: it drops off
      const [, , , , repo, , number] = url.split('/');
      linked.set(url, { url, repo, number: Number(number), title: v.title ?? url, author: v.author ?? '', draft: v.draft, updated_at: v.checked_at ?? '', checks: v.checks, review: v.review, you: v.you ?? null });
    }
    for (const [key, urls] of Object.entries(links)) {
      if (!prsByKey[key]) continue;
      for (const u of urls) if (linked.has(u) && !prsByKey[key].some((p) => p.url === u)) prsByKey[key].push(linked.get(u)!);
    }
    const mine = mineHits.map(toPr);
    const all = [...mine, ...Object.values(prsByKey).flat()].filter((p) => p.checks === null);
    for (let i = 0; i < all.length; i += 5) {
      await Promise.all(all.slice(i, i + 5).map(async (p) => {
        const v = await readPr(p.url);
        if (!v.error) { p.checks = v.checks; p.review = v.review; p.you = v.you ?? null; }
      }));
    }
    // Added PRs that merged or closed leave the list (and the manual list).
    const gone = m.added.filter((x) => PR_URL.test(x) && !linked.has(x));
    if (gone.length) this.store.setMeta(MANUAL, { ...this.manual(), added: this.manual().added.filter((x) => !gone.includes(x)) });
    const addedPrs = m.added.filter((x) => linked.has(x)).map((x) => linked.get(x)!);
    this.store.setMeta(SNAP, { at: new Date().toISOString(), mine, tickets, prsByKey, addedPrs, board_error: board.e } satisfies Snapshot);
  }

  /** The page's rows from the snapshot, with sessions read fresh (they change at any moment). */
  view(): PrsData {
    const s = this.snap();
    const m = this.manual();
    const ts = this.sessions();
    const ownerOf = (url: string) => ts.find((t) => parsePrList(t.prs_json).includes(url) && !t.review_json);
    // A ticket's review session (#98: one for all its PRs): posted when every draft is, the strictest verdict.
    const reviewOf = (urls: string[]) => {
      for (const t of ts) {
        const ds = parseReviews(t.review_json);
        if (!ds.some((d) => urls.includes(d.pr))) continue;
        const verdict = ['REQUEST_CHANGES', 'COMMENT', 'APPROVE'].find((v) => ds.some((d) => (d.posted ?? d.last)?.verdict === v)) ?? null;
        const followUp = ds.some((d) => d.proposed && !d.posted && d.last) && ds.every((d) => d.posted || d.last);
        return { id: t.id, name: t.name, review: ds.every((d) => d.posted) ? 'posted' as const : ds.every((d) => d.proposed) ? 'proposed' as const : 'none' as const, verdict, followUp, toPost: ds.filter((d) => d.proposed && !d.posted).length, total: ds.length };
      }
      return null;
    };
    if (!s) return { mine: [], reviews: [], read_at: null, board_error: null };
    const needsMe = (p: Pr) => (p.checks?.fail ? 2 : 0) + (p.review === 'CHANGES_REQUESTED' ? 2 : 0) + (p.review === 'APPROVED' ? -1 : 0);
    const mine = s.mine.map((p) => { const t = ownerOf(p.url); return { ...p, session: t ? { id: t.id, name: t.name, pages: parsePages(t.pages_json) } : null }; })
      .sort((a, b) => needsMe(b) - needsMe(a) || b.updated_at.localeCompare(a.updated_at));
    const myPrs = new Set(s.mine.map((p) => p.url));
    const reviews: ReviewRow[] = s.tickets.map((t) => {
      const found = s.prsByKey[t.key] ?? [];
      const prs = found.filter((p) => !myPrs.has(p.url));
      return { key: t.key, title: t.summary, dev: prs[0]?.author || t.reporter, status: t.status, release: t.release ?? null, prs, own: found.length - prs.length, added: m.added.includes(t.key) ? t.key : null, session: reviewOf(prs.map((p) => p.url)) };
    });
    // A ticket read only because a session names it (not on the board, not added) goes when that session already has a row (269: its PRs name CHECKOUT-30619, its board ticket is 31008).
    const onBoard = (r: ReviewRow) => r.status === (team().jira.reviewStatus ?? 'Code Review') || (r.key != null && m.added.includes(r.key));
    for (let i = reviews.length - 1; i >= 0; i--) {
      const r = reviews[i];
      if (!onBoard(r) && reviews.some((o) => o !== r && o.session && o.session.id === r.session?.id)) reviews.splice(i, 1);
    }
    const inTickets = new Set(reviews.flatMap((r) => r.prs.map((p) => p.url)));
    for (const p of s.addedPrs) {
      if (inTickets.has(p.url) || !m.added.includes(p.url)) continue;
      reviews.push({ key: null, title: p.title, dev: p.author, status: null, prs: [p], own: 0, added: p.url, session: reviewOf([p.url]) });
    }

    // PM #17: every open review session has a row, even when its PR is on no board ticket (api#1565, sent back to its dev).
    const listed = new Set(reviews.flatMap((r) => r.prs.map((p) => p.url)));
    for (const t of ts) {
      if (t.done) continue;
      const prs: Pr[] = parseReviews(t.review_json).flatMap((d) => {
        const m = d.pr.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
        const v = this.livePrs(t).find((x) => x.url === d.pr); // the session's own gh read: live title and CI
        return m && !listed.has(d.pr) ? [{ url: d.pr, repo: m[1], number: Number(m[2]), title: v?.title ?? t.name, author: d.author ?? '', draft: v?.draft ?? false, updated_at: '', checks: v?.checked_at ? v.checks : null, review: v?.review ?? null, you: v?.you ?? null }] : [];
      });
      // The ticket from the session, else from the PR titles ("… (CHECKOUT-30708)").
      const key = t.jira_key ?? (hasTeam() ? ticketIn(prs.map((p) => p.title)) : null);
      if (prs.length) reviews.push({ key, title: prs[0].title, dev: prs[0].author, status: null, prs, own: 0, added: null, session: reviewOf(prs.map((p) => p.url)) });
    }
    // Ticket keys added but not read yet (the next read fills them in).
    for (const k of m.added.filter((x) => TICKET.test(x) && !s.tickets.some((t) => t.key === x))) {
      reviews.push({ key: k, title: 'Reading Jira…', dev: '', status: null, prs: [], own: 0, added: k, session: null });
    }
    return { mine, reviews, read_at: s.at, board_error: s.board_error };
  }
}

/** Tickets from a Jira search tool result (the connector returns { issues: { nodes: [...] } } or { issues: [...] }). */
type JiraComment = { author?: { accountId?: string; displayName?: string }; created?: string; body?: unknown };
/** The ticket's newest comment, in the watcher's shape (PM #23: noticed with the watcher off too). */
function lastComment(v: unknown): LastComment | null {
  const c = ((v as { comments?: JiraComment[] } | null)?.comments ?? []).at(-1);
  if (!c?.created || !Number.isFinite(Date.parse(c.created))) return null;
  return { author_id: c.author?.accountId ?? null, author: c.author?.displayName ?? null, created: c.created, text: adfText(c.body).trim().slice(0, 400) };
}

function releaseOf(v: unknown): Release | null {
  const r = (Array.isArray(v) ? v as { name?: string; releaseDate?: string; released?: boolean }[] : []).at(-1);
  return r?.name ? { name: r.name, date: r.releaseDate ?? null, released: !!r.released } : null;
}

export function parseTickets(content: unknown): Ticket[] {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: { text?: string }) => c?.text ?? '').join('') : '';
  const j = JSON.parse(text) as { issues?: unknown };
  const list = (Array.isArray(j.issues) ? j.issues : (j.issues as { nodes?: unknown[] } | undefined)?.nodes ?? []) as { key?: string; fields?: Record<string, unknown> }[];
  return list.filter((i) => typeof i.key === 'string').map((i) => {
    const f = i.fields ?? {};
    return {
      key: i.key!, summary: String(f.summary ?? ''),
      reporter: String((f.reporter as { displayName?: string } | null)?.displayName ?? ''),
      prs: [...new Set((JSON.stringify([f.description ?? '', f.comment ?? '']).match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g) ?? []))],
      status: String((f.status as { name?: string } | null)?.name ?? ''),
      last_comment: lastComment(f.comment),
      release: releaseOf(f.fixVersions),
    };
  });
}
