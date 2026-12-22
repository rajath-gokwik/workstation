// Pure display rules for the issue page (unit-tested in tests/display.test.ts).

export type Tone = 'ok' | 'danger' | 'muted';

/** Signal property: only alerts with a live metric can be "Still firing". */
export function signalLabel(signalRecovered: boolean | null | undefined, isAlert: boolean | null | undefined): { text: string; tone: Tone } {
  if (signalRecovered === true) return { text: 'Recovered', tone: 'ok' };
  if (signalRecovered === false && isAlert) return { text: 'Still firing', tone: 'danger' };
  return { text: 'n/a', tone: 'muted' };
}

/**
 * A live approval whose steps are still running: the issue is `approved` and its note says Executing/Finishing.
 * A dry run also stays `approved` (note "Approved (dry run)"), but nothing is running for it.
 */
export function isExecuting(state: string, stateNote: string | null | undefined): boolean {
  return state === 'approved' && !/dry run/i.test(stateNote ?? '');
}

/** Why the last approval posted nothing, when it put the reply back to ready; null otherwise. */
export function approvalFailure(state: string, stateNote: string | null | undefined): string | null {
  const m = state === 'ready' ? (stateNote ?? '').match(/^(?:Executor failed|Approval refused|Not posted): (.+)/) : null;
  return m && m[1];
}

const firstLine = (t: string | null | undefined) => (t ?? '').split('\n')[0].trim() || null;

/**
 * The one-line note in the grey box under the findings, or null to hide the box.
 * States that need a button (failed, needs_reconciliation) always get a short fixed line.
 */
export function actionNote(state: string, note: string | null | undefined, stateNote: string | null | undefined): string | null {
  switch (state) {
    case 'failed': return 'Investigation failed.';
    case 'needs_reconciliation': return 'Interrupted mid-action — check Jira/Slack by hand.';
    case 'approved': case 'partial': case 'done': return firstLine(stateNote) ?? firstLine(note);
    case 'new': case 'investigating': return null;
    case 'waiting': return firstLine(note) ?? firstLine(stateNote);
    default: return firstLine(note);
  }
}

/** The one-line wrap-up status on a done issue, or null when there is none. */
export function wrapupLine(status: string | null, error: string | null, handledBy: string | null = null): { text: string; retry: boolean } | null {
  switch (status) {
    case 'in_session': return { text: handledBy ? `Wrap-up sent to ${handledBy}, the session that took it over (grade + skill update) — see that session` : 'Wrap-up sent to the session (grade + skill update) — see the conversation', retry: true };
    case 'failed': return { text: `Wrap-up failed${error ? ` — ${error.split('\n')[0]}` : ''}`, retry: true };
    case 'skipped': return { text: `No wrap-up${error ? ` — ${error}` : ''}`, retry: true };
    default: return null;
  }
}

/**
 * The Issues page counters. "Raised today" uses the ticket's own creation time (first seen only when the source gave
 * none), so an older ticket the console happens to pick up today doesn't count as new.
 */
export function issueCounts(issues: { state: string; created_at: string | null; seen_at: string; updated_at: string }[], now = new Date()): { raisedToday: number; open: number; closedToday: number } {
  const day = now.toDateString();
  const today = (iso: string | null) => !!iso && new Date(iso).toDateString() === day;
  const finished = (s: string) => s === 'done' || s === 'not_ours';
  return {
    raisedToday: issues.filter((i) => today(i.created_at ?? i.seen_at)).length,
    open: issues.filter((i) => !finished(i.state)).length,
    closedToday: issues.filter((i) => i.state === 'done' && today(i.updated_at)).length,
  };
}

/** The three sources Refresh can check, in header order. */
export const REFRESH_SOURCES: { id: 'jira' | 'health' | 'fire'; name: string }[] = [
  { id: 'jira', name: 'Jira' },
  { id: 'health', name: 'Slack 1' },
  { id: 'fire', name: 'Slack 2' },
];
/** A row of the Refresh menu: a feed source, or an imported link ("link:<id>"). */
export interface RefreshRow { id: string; name: string }

/** "Jira", "Jira + #fire", or "" when every row is picked (the plain Refresh). */
export function sourcesLabel(sources: readonly string[], rows: readonly RefreshRow[] = REFRESH_SOURCES): string {
  const picked = rows.filter((s) => sources.includes(s.id));
  return picked.length === rows.length ? '' : picked.length > 2 ? `${picked.length} sources` : picked.map((s) => s.name).join(' + ');
}

/** The Refresh button's text while a check runs. */
export function checkingLabel(sources: readonly string[] | undefined, rows: readonly RefreshRow[] = REFRESH_SOURCES): string {
  const l = sourcesLabel(sources ?? [], rows);
  return sources?.length && l ? `Checking ${l}…` : 'Checking…';
}

/** My PRs: deploy-only PRs fold away: "[DO NOT MERGE]", "DO NOT MERGE:" and the deploy-slot chores (PM #34). */
export const parked = (p: { title: string }) => /^\[?do not merge\b|^chore\(deploy\):/i.test(p.title);
