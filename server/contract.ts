// Investigator output contract (field names the UI renders; see DESIGN.md).

export const VERDICTS = ['not_an_issue', 'bug', 'needs_info', 'not_ours', 'needs_human'] as const;
export const ACTIONS = ['close_alert', 'reply_and_close_sr', 'reply_thread', 'redirect', 'wait', 'escalate'] as const;

/**
 * The only reasons an issue may wait (2 Dec). Every ticket ends in a fix or a reply + close, whoever it's assigned to
 * and whatever others commented; "someone else owns it" is not a blocker.
 */
export const BLOCKERS = {
  fix_in_review: 'our fix PR is open or waiting to deploy',
  needs_you: 'a decision or an action only the user can take (named in detail)',
  tool_down: 'a system or connector needed to answer is unreachable right now',
  awaiting_answer: 'we already asked the reporter/merchant a question on the ticket and need the answer',
} as const;
export type BlockerKind = keyof typeof BLOCKERS;
export const isBlockerKind = (k: unknown): k is BlockerKind => typeof k === 'string' && Object.hasOwn(BLOCKERS, k);
/** Detail that only says someone else owns it: not a blocker. */
const OWNERSHIP_ONLY = /\b(assigned to|assignee|owns (it|the fix|this)|owner is|his ticket|her ticket|their ticket|on (his|her|their) plate)\b/i;

export interface InvestigationResult {
  /** Short plain-words title (≤8 words); the UI falls back to the source title when absent. */
  title?: string | null;
  /** True only for an alert with a live metric (OpsGuard/SigNoz ticket, #health-channel alert). */
  is_alert?: boolean;
  /** One line (≤15 words): what Rajath should do next. */
  action_note?: string | null;
  summary: string;
  cause: string;
  evidence: { src: string; text: string }[];
  impact: string;
  signal_recovered: boolean | null;
  verdict: (typeof VERDICTS)[number];
  recommended_action: (typeof ACTIONS)[number];
  owner_if_not_ours?: string | null;
  /**
   * The Jira close. close_alert: default Leading Indicators; "third_party" = 3rd Party Issue (e.g. Nector down).
   * "not_an_issue" (close_alert or reply_and_close_sr) = Not an Issue / resolution Not an Issue — a Production Bug that
   * is working as designed (its workflow has no Complete from TO DO).
   */
  resolution?: 'third_party' | 'not_an_issue' | null;
  /** recommended_action "wait" only: the real blocker (BLOCKERS). */
  blocker?: { kind: BlockerKind; detail: string } | null;
  /**
   * A Jira reply that doesn't close (reply_thread / redirect / escalate / wait): after the comment, assign the ticket to
   * this person (display name) and/or move it along these statuses by name (CHECKOUT-30615: assign to the reviewer and
   * move to Code Review; CHECKOUT-30677/30719: a redirect left the ticket where it was). Read back like the comment.
   */
  jira_after?: JiraAfter | null;
  /** `attachments`: file names in the issue's reports folder to attach with a Jira reply (Rajath confirms them on the card). */
  draft: { channel: 'jira' | 'slack' | 'github'; target: string; text: string; attachments?: string[]; unverified?: string[] } | null;
  chart?: { title: string; sub?: string; status?: string; threshold?: number | null; series: { t: string; v: number }[] } | null;
  trace: { step: string; took: string }[];
}

export interface JiraAfter { assign_to?: string; move_to?: string[] }
const CLOSING = ['close_alert', 'reply_and_close_sr'];

/** jira_after from a proposal: a name and/or a status path (a string is one status). Null when there's nothing usable. */
export function parseJiraAfter(v: unknown): JiraAfter | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const assign = typeof o.assign_to === 'string' && o.assign_to.trim() ? o.assign_to.trim().replace(/^\[~|\]$/g, '').replace(/^@/, '').slice(0, 60) : null;
  const raw = typeof o.move_to === 'string' ? [o.move_to] : Array.isArray(o.move_to) ? o.move_to : [];
  const move = raw.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().slice(0, 40)).slice(0, 6);
  if (!assign && !move.length) return null;
  return { ...(assign ? { assign_to: assign } : {}), ...(move.length ? { move_to: move } : {}) };
}

/** A plain file name (same rule as reports.ts reportPath). */
export const ATTACHMENT_NAME = /^[\w][\w .()-]{0,150}$/;

export const CONTRACT_TEXT = `{
  "title": "plain-words title, at most 8 words, no ticket key, no braces or FD ids — e.g. 'Upsell edits not showing at checkout'",
  "is_alert": true | false,
  "summary": "1-2 plain sentences: the conclusion (shown first) and the current state",
  "cause": "one sentence, with the line/config/data that proves it",
  "evidence": [{"src": "SigNoz|Orders|Code|Probe|Jira|Slack|Payments|...", "text": "one verified fact with its number"}],
  "impact": "at most 8 words, e.g. '2 merchants' or '58 refunds'",
  "signal_recovered": "true | false for an alert with a live metric; null for everything else (service requests, FIRE posts)",
  "action_note": "one line, at most 15 words: what the user should do next",
  "verdict": "not_an_issue | bug | needs_info | not_ours | needs_human",
  "recommended_action": "close_alert | reply_and_close_sr | reply_thread | redirect | wait | escalate",
  "owner_if_not_ours": "team or board, or null",
  "draft": {"channel": "jira | slack | github", "target": "e.g. PROJ-123, the Slack thread (who it tags), or OWNER/REPO#123 for a GitHub issue", "text": "the exact reply, following the skill's Writing rules", "attachments": ["file names from this issue's Files to attach with a Jira reply; omit when none"], "unverified": ["claims in the text you could not verify; omit when none"]} | null,
  "chart": {"title": "...", "sub": "per 5 min · threshold 25", "status": "Recovered", "threshold": 25, "series": [{"t": "21:05", "v": 610}]} | null,
  "trace": [{"step": "what you checked", "took": "12s"}]
}`;

/** Finds the last JSON object in text: prefers the last ```json fence, else the last balanced {...}. */
export function extractLastJson(text: string): unknown {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  for (let i = fences.length - 1; i >= 0; i--) {
    try { return JSON.parse(fences[i][1]); } catch { /* try the next one */ }
  }
  // Otherwise the last balanced top-level {...} that parses.
  let found: unknown;
  let i = text.indexOf('{');
  while (i !== -1) {
    const end = matchBrace(text, i);
    if (end !== -1) {
      try { found = JSON.parse(text.slice(i, end + 1)); i = text.indexOf('{', end + 1); continue; } catch { /* not JSON */ }
    }
    i = text.indexOf('{', i + 1);
  }
  if (found !== undefined) return found;
  return undefined;
}

function matchBrace(text: string, start: number): number {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

const str = (v: unknown): v is string => typeof v === 'string';

export type ParseResult = { ok: true; value: InvestigationResult } | { ok: false; error: string };

export function parseInvestigation(text: string): ParseResult {
  const j = extractLastJson(text) as Record<string, unknown> | undefined;
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, error: 'no JSON object found' };
  const errs: string[] = [];
  if (!str(j.summary) || !j.summary.trim()) errs.push('summary');
  if (!str(j.cause)) errs.push('cause');
  if (!str(j.impact)) errs.push('impact');
  if (!(VERDICTS as readonly unknown[]).includes(j.verdict)) errs.push('verdict');
  if (!(ACTIONS as readonly unknown[]).includes(j.recommended_action)) errs.push('recommended_action');
  if (!(j.signal_recovered === null || typeof j.signal_recovered === 'boolean' || j.signal_recovered === undefined)) errs.push('signal_recovered');
  const evidence = Array.isArray(j.evidence) ? j.evidence : null;
  if (!evidence || !evidence.every((e) => e && str(e.src) && str(e.text))) errs.push('evidence');
  const trace = j.trace === undefined ? [] : Array.isArray(j.trace) ? j.trace : null;
  if (!trace || !trace.every((t) => t && str(t.step))) errs.push('trace');
  let draft: InvestigationResult['draft'] = null;
  if (j.draft != null) {
    const d = j.draft as Record<string, unknown>;
    if ((d.channel === 'jira' || d.channel === 'slack' || d.channel === 'github') && str(d.target) && str(d.text) && d.text.trim()) {
      const att = Array.isArray(d.attachments) ? [...new Set(d.attachments.filter((n): n is string => typeof n === 'string' && ATTACHMENT_NAME.test(n)))] : [];
      const unv = Array.isArray(d.unverified) ? d.unverified.filter((u): u is string => typeof u === 'string' && !!u.trim()).map((u) => u.trim().slice(0, 200)).slice(0, 5) : [];
      draft = { channel: d.channel, target: d.target, text: d.text, ...(d.channel === 'jira' && att.length ? { attachments: att } : {}), ...(unv.length ? { unverified: unv } : {}) };
    } else errs.push('draft');
  }
  let chart: InvestigationResult['chart'] = null;
  if (j.chart != null) {
    const c = j.chart as Record<string, unknown>;
    const series = Array.isArray(c.series) ? c.series : [];
    if (str(c.title) && series.length >= 2 && series.every((p) => p && str(p.t) && typeof p.v === 'number' && Number.isFinite(p.v))) {
      chart = { title: c.title, sub: str(c.sub) ? c.sub : undefined, status: str(c.status) ? c.status : undefined,
        threshold: typeof c.threshold === 'number' ? c.threshold : null, series: series as { t: string; v: number }[] };
    } // a malformed optional chart is dropped, not fatal
  }
  let blocker: InvestigationResult['blocker'] = null;
  if (j.recommended_action === 'wait') {
    const b = (j.blocker ?? {}) as Record<string, unknown>;
    if (!isBlockerKind(b.kind) || !str(b.detail) || !b.detail.trim()) errs.push(`blocker (wait needs a real blocker — blocker: {kind: ${Object.keys(BLOCKERS).join(' | ')}, detail: "…"}; otherwise give the fix or a reply and close)`);
    else if (b.kind !== 'needs_you' && OWNERSHIP_ONLY.test(b.detail)) errs.push('blocker (the ticket being someone else\'s is not a blocker: give the fix or a reply and close)');
    else blocker = { kind: b.kind, detail: b.detail.trim().split('\n')[0].slice(0, 200) };
  }
  if (errs.length) return { ok: false, error: `invalid fields: ${errs.join(', ')}` };
  const after = draft?.channel === 'jira' && !CLOSING.includes(j.recommended_action as string) ? parseJiraAfter(j.jira_after) : null;
  const title = str(j.title) ? cleanTitle(j.title) : null;
  const actionNote = str(j.action_note) && j.action_note.trim() ? j.action_note.trim().split('\n')[0] : null;
  return {
    ok: true,
    value: {
      title, is_alert: j.is_alert === true, action_note: actionNote,
      summary: j.summary as string, cause: j.cause as string, impact: j.impact as string,
      evidence: (evidence as InvestigationResult['evidence']).slice(0, MAX_EVIDENCE),
      signal_recovered: (j.signal_recovered ?? null) as boolean | null,
      verdict: j.verdict as InvestigationResult['verdict'],
      recommended_action: j.recommended_action as InvestigationResult['recommended_action'],
      owner_if_not_ours: str(j.owner_if_not_ours) ? j.owner_if_not_ours : null,
      ...(j.resolution === 'third_party' && j.recommended_action === 'close_alert' ? { resolution: 'third_party' as const } : {}),
      ...(j.resolution === 'not_an_issue' && (j.recommended_action === 'close_alert' || j.recommended_action === 'reply_and_close_sr') ? { resolution: 'not_an_issue' as const } : {}),
      ...(blocker ? { blocker } : {}),
      ...(after ? { jira_after: after } : {}),
      draft, chart,
      trace: (trace as { step: string; took?: unknown }[]).map((t) => ({ step: t.step, took: str(t.took) ? t.took : '' })),
    },
  };
}

export const MAX_EVIDENCE = 4;

/** Strips ticket keys, {braces} and FD ids the model may copy from the source title. */
export function cleanTitle(t: string): string | null {
  const c = t
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\b[A-Z][A-Z0-9]+-\d+\b/g, ' ')
    .replace(/\bFD\s*#?\s*\d+\b/gi, ' ')
    .replace(/[-–—:|]{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:|]+|[\s\-–—:|]+$/g, '');
  return c || null;
}

/** Source-aware cleanup: only alerts with a live metric carry a signal state. */
export function normalizeForSource(r: InvestigationResult, source: 'jira' | 'health' | 'fire' | 'github'): InvestigationResult {
  const isAlert = source === 'fire' || source === 'github' ? false : r.is_alert === true;
  return { ...r, is_alert: isAlert, signal_recovered: isAlert ? r.signal_recovered : null };
}

/** Where an investigation result puts the issue on the board. */
export function stateForResult(r: InvestigationResult): 'ready' | 'waiting' | 'not_ours' {
  if (r.verdict === 'not_ours' && !r.draft) return 'not_ours';
  // A wait with a reply ("post this pointer, then the dev fixes it") shows its card: the page and the executor only act
  // on ready. CHECKOUT-30638/30750/30754 sat in waiting with a card nobody could see (8 Dec).
  if (r.recommended_action === 'wait' && !r.draft) return 'waiting';
  if (r.recommended_action === 'close_alert' && r.signal_recovered === false) return 'waiting';
  return 'ready';
}
