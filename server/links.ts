// Imported GitHub links (see github.ts): preview → import the ticked issues → re-read on every Refresh.
// Imported issues are ordinary console issues (source 'github'): queued like a new Jira ticket, one session each.
import { bus } from './events.ts';
import { msg } from './messages.ts';
import { fetchLink, issueExternalId, linkName, linkUrl, parseGithubLink, type GhIssue, type GhLink } from './github.ts';
import type { Ctx } from './runs.ts';
import type { IssueRow, LinkRow } from './store.ts';

export interface PreviewIssue { number: number; title: string; url: string; state: 'OPEN' | 'CLOSED'; labels: string[]; created_at: string; issue_id: number | null }
export interface Preview { url: string; name: string; repo: string; query: string | null; issues: PreviewIssue[]; link_id: number | null }

/** States an issue can be closed from when it leaves its link (same set as "Closed in Jira"). */
const OPEN_STATES = ['new', 'ready', 'waiting', 'failed'];
export const LEFT_LINK = 'Closed on GitHub (or no longer matches the imported link)';

const asLink = (r: LinkRow): GhLink => ({ repo: r.repo, query: r.query, number: r.number });

export class Links {
  constructor(private ctx: Ctx) {}

  private known(repo: string, n: number): IssueRow | null { return this.ctx.store.findIssue('github', issueExternalId(repo, n)); }

  async preview(raw: string): Promise<Preview> {
    const l = parseGithubLink(raw);
    const url = linkUrl(l);
    const issues = await fetchLink(l);
    return {
      url, name: linkName(l), repo: l.repo, query: l.query, link_id: this.ctx.store.linkByUrl(url)?.id ?? null,
      issues: issues.map((i) => ({ number: i.number, title: i.title, url: i.url, state: i.state, labels: i.labels, created_at: i.createdAt, issue_id: this.known(l.repo, i.number)?.id ?? null })),
    };
  }

  /** Saves the link and brings in the ticked open issues; the unticked ones are remembered and never added later. */
  async import(raw: string, numbers: number[]): Promise<{ link: LinkRow; added: number[] }> {
    const l = parseGithubLink(raw);
    const issues = await fetchLink(l);
    const want = new Set(numbers);
    const open = issues.filter((i) => i.state === 'OPEN');
    const skipped = open.filter((i) => !want.has(i.number)).map((i) => i.number);
    const link = this.ctx.store.addLink({ url: linkUrl(l), repo: l.repo, query: l.query, number: l.number, name: linkName(l), skipped });
    const added = this.insert(link, open.filter((i) => want.has(i.number)));
    this.ctx.store.linkSynced(link.id, null);
    this.ctx.log(`link ${link.name}: imported ${added.length} of ${open.length} open issues`);
    return { link: this.ctx.store.link(link.id)!, added };
  }

  /** Re-reads one link: adds new matches (not skipped), closes known ones that left it or were closed on GitHub. */
  async sync(id: number): Promise<{ added: number; closed: number; error?: string }> {
    const { store } = this.ctx;
    const link = store.link(id);
    if (!link) return { added: 0, closed: 0, error: msg('links.notFound') };
    let issues: GhIssue[];
    try { issues = await fetchLink(asLink(link)); } catch (e) {
      const error = (e as Error).message;
      store.linkSynced(id, error);
      return { added: 0, closed: 0, error };
    }
    const skipped = new Set(JSON.parse(link.skipped_json) as number[]);
    const open = issues.filter((i) => i.state === 'OPEN');
    const added = this.insert(link, open.filter((i) => !skipped.has(i.number))).length;
    const still = new Set(open.map((i) => issueExternalId(link.repo, i.number)));
    let closed = 0;
    for (const iss of store.issuesOfLink(id)) {
      if (still.has(iss.external_id) || !OPEN_STATES.includes(iss.state)) continue;
      try { store.transition(iss.id, 'done', LEFT_LINK); closed++; bus.publish({ type: 'issue', id: iss.id }); } catch { /* not allowed from this state */ }
    }
    store.linkSynced(id, null);
    if (added || closed) this.ctx.log(`link ${link.name}: ${added} new, ${closed} closed`);
    return { added, closed };
  }

  /** Every saved link, or the given ones. Errors are kept on the link (shown in the Refresh menu), never thrown. */
  async syncAll(ids?: number[]): Promise<{ added: number; errors: string[] }> {
    let added = 0;
    const errors: string[] = [];
    for (const l of this.ctx.store.links()) {
      if (ids && !ids.includes(l.id)) continue;
      const r = await this.sync(l.id);
      added += r.added;
      if (r.error) errors.push(`${l.name}: ${r.error}`);
    }
    return { added, errors };
  }

  private insert(link: LinkRow, issues: GhIssue[]): number[] {
    const ids: number[] = [];
    for (const i of issues) {
      const id = this.ctx.store.insertIssue({
        source: 'github', external_id: issueExternalId(link.repo, i.number), title: i.title.slice(0, 200), url: i.url,
        created_at: i.createdAt, raw_excerpt: i.body || null, link_id: link.id,
      });
      if (id != null) { ids.push(id); bus.publish({ type: 'issue', id }); }
    }
    return ids;
  }
}
