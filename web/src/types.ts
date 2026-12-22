export type State = 'new' | 'investigating' | 'ready' | 'waiting' | 'not_ours' | 'joined' | 'failed' | 'approved' | 'partial' | 'needs_reconciliation' | 'done';
export type Source = 'jira' | 'health' | 'fire' | 'github';

export interface SessionBrief { terminal: number; status: 'working' | 'asking' | 'idle' | 'stopped' | 'exited' | 'starting' }

export interface IssueSummary {
  /** The issue's Claude Code session (null until one started). */
  session?: SessionBrief | null;
  id: number; ukey: string; source: Source; external_id: string; title: string; url: string | null; merchant: string | null;
  created_at: string | null; seen_at: string; updated_at: string; state: State; state_note: string | null;
  /** Naming rule: `key` is the source identity (CHECKOUT-30595, FIRE 21:03); `title` the ticket's own summary or merchant · post. */
  key: string; ai_title: string | null; is_alert: boolean | null; action_note: string | null;
  /** The incident this item belongs to (null = it is an incident / standalone). */
  parent_id: number | null;
  kwikscout?: KwikStage | null;
  wrapup_status: string | null; wrapup_error: string | null;
  summary: string | null; verdict: string | null; signal_recovered: boolean | null; has_draft: boolean; recommended_action: string | null;
}

export interface KwikStage { stage: 'none' | 'reserved' | 'recorded' | 'graded'; label: string | null; verdict: string | null; grade: string | null }

export interface Planned { action: string; target: string; label: string; note: string }

/** An incident member on its incident's page: enough for its own reply card. */
export interface Member extends IssueSummary {
  inv_version: number; draft_text: string | null; raw_excerpt: string | null;
  draft: Result['draft']; planned: Planned | null; approvals: Approval[];
}

export interface Result {
  title?: string | null; is_alert?: boolean; action_note?: string | null;
  summary: string; cause: string; evidence: { src: string; text: string }[]; impact: string; signal_recovered: boolean | null;
  verdict: string; recommended_action: string; owner_if_not_ours?: string | null;
  draft: { channel: 'jira' | 'slack' | 'github'; target: string; text: string; attachments?: string[]; unverified?: string[] } | null;
  chart?: { title: string; sub?: string; status?: string; threshold?: number | null; series: { t: string; v: number }[] } | null;
  trace: { step: string; took: string }[];
}

/** A conversation message (data assistant) or an issue's posting-log line (role system). */
export interface Message { id: number; role: 'user' | 'assistant' | 'system'; text: string; created_at: string }

export interface Approval { id: number; action: string; target: string; text: string; status: string; dry_run: number; approved_at: string; result: string | null }

export interface IssueDetail extends IssueSummary {
  raw_excerpt: string | null; inv_version: number; result: Result | null;
  draft_text: string | null; planned: Planned | null;
  members: Member[]; ready_in_incident: number[];
  messages: Message[]; approvals: Approval[];
  posted: { approval_id: number; target: string; text: string; posted_at: string } | null; action_running: boolean;
  /** Another session took this issue over; its wrap-up goes there. */
  handled_by?: { id: number; name: string | null } | null;
  files: { name: string; size: number; modified: string }[];
}


export interface Win { utilization: number; resetsAt: number | null }
export interface AppState {
  watcher: { on: boolean; banner: string | null; ticking: boolean; tickingSources?: string[]; lastTickAt: string | null; nextTickAt: string | null; intervalMinutes: number };
  cursors: { source: string; cursor: string | null; last_success_at: string | null }[];
  links?: LinkInfo[];
  awake?: { on: boolean; since: string | null };
  /** Memory pressure: queued issues start only once it clears. */
  queueHeld?: boolean;
  usage: { five_hour: Win | null; seven_day: Win | null; consoleSevenDayShare: number; codex: { usedPercent: number; resetsAt: number | null } | null };
  policy: { status: 'unknown' | 'checking' | 'ok' | 'failed'; reason: string | null; violations: string[]; toolCount: number; note?: string | null };
  executorLive: boolean;
  investigating: number[];
  /** Updates from GitHub's main (server/updates.ts): behind = new on main, own = yours not on main. */
  update?: UpdateState;
  me?: { name: string };
  /** The team plugin's labels; null until Setup chooses one. */
  team?: { name: string; jiraSite: string; project: string; devSkill: string; channels: Record<'health' | 'fire', { label: string; short: string }> } | null;
}

/** An imported GitHub issues link (re-read on every Refresh). */
export interface LinkInfo { id: number; name: string; url: string; last_sync_at: string | null; last_error: string | null; issues: number }

export interface UpdateCard {
  new: string[];
  yours: { what: string; outcome: 'kept' | 'adapted' | 'covered by main' | 'dropped'; note?: string }[];
  choices: { question: string; answer: string | null }[];
  checks: string;
  ready: boolean;
}
export interface UpdateState {
  app: { behind: number; own: number }; team: { behind: number; own: number }; checkedAt: string | null; error: string | null;
  repo: string | null; card: UpdateCard | null; merging: boolean;
  branches: { name: string; author: string; at: string; commits: string[] }[];
}
