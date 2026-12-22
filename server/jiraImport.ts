// Add one Jira ticket as an issue (10 Dec: off oncall he doesn't refresh everything, but still brings in a ticket).
// Its summary comes from one Jira read (the PRs page's board read with `key = …`); its session starts like any new issue.
import { msg } from './messages.ts';
import type { Ticket } from './prsPage.ts';
import { TICKET } from './prsPage.ts';
import type { Store } from './store.ts';
import { jiraUrl } from './team.ts';

export class JiraImportError extends Error { constructor(message: string, readonly status: number) { super(message); } }

/** A key or a /browse/ link → the issue's id (a known ticket just returns its incident's id). */
export async function importJira(raw: unknown, store: Store, readJira: (jql: string) => Promise<Ticket[]>): Promise<{ id: number; added: boolean }> {
  const key = String(raw ?? '').trim().toUpperCase().replace(/^.*\/BROWSE\//, '').replace(/[?#].*$/, '');
  if (!TICKET.test(key)) throw new JiraImportError(msg('jira.badKey'), 400);
  const known = store.findIssue('jira', key);
  if (known) return { id: known.parent_id ?? known.id, added: false };
  let t: Ticket | undefined;
  try { t = (await readJira(`key = ${key}`)).find((x) => x.key === key); } catch (e) { throw new JiraImportError(msg('jira.readFailed', { key, error: (e as Error).message }), 502); }
  const id = t ? store.insertIssue({ source: 'jira', external_id: key, title: t.summary || key, url: jiraUrl(key) }) : null;
  if (id == null) throw new JiraImportError(msg('jira.notFound', { key }), 404);
  return { id, added: true };
}
