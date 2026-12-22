export const STATES = ['new', 'investigating', 'ready', 'waiting', 'not_ours', 'joined', 'failed', 'approved', 'partial', 'needs_reconciliation', 'done'] as const;
export type State = (typeof STATES)[number];

export const TRANSITIONS: Record<State, readonly State[]> = {
  // 'done' from new/ready/waiting/failed = the ticket was closed in Jira outside the console.
  new: ['investigating', 'not_ours', 'joined', 'done'],
  // 'done' from investigating = the ticket was closed in Jira while its session was still working on it.
  investigating: ['ready', 'waiting', 'not_ours', 'failed', 'new', 'done'],
  ready: ['approved', 'investigating', 'not_ours', 'waiting', 'done'],
  waiting: ['investigating', 'ready', 'not_ours', 'done'],
  // 'new' = Put back: it joins the queue again like a fresh ticket.
  not_ours: ['investigating', 'new'],
  // 'joined' = chatter in an incident (a post that adds to it, no answer of its own). Detaching makes it its own issue.
  joined: ['new', 'done'],
  failed: ['investigating', 'not_ours', 'done'],
  approved: ['done', 'partial', 'ready', 'needs_reconciliation'],
  // The executor died mid-action: a human checks Jira/Slack and says what happened. Never retried automatically.
  needs_reconciliation: ['done', 'ready'],
  // 'approved' = Finish remaining steps (only the ones that didn't succeed, same approval).
  partial: ['done', 'ready', 'investigating', 'approved'],
  done: ['investigating'],
};

export function canTransition(from: State, to: State): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * A ticket that drops out of the open oncall filter was closed, moved to another board (new key, often still New) or
 * set to a status outside the filter — the collector can't tell which (#47 #63 #77: moves were reported as "Closed").
 * The wrap-up has the session read the ticket and record what really happened (LEFT_FILTER_WRAPUP).
 */
export const CLOSED_IN_JIRA = 'Left the open oncall filter in Jira (closed, moved to another board, or a status outside the filter)';
