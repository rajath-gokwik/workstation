// Code review of someone else's PR: the session proposes a review (propose_review), Rajath ticks and edits findings
// and picks the verdict on the session page, and the console posts exactly that as one GitHub review, then reads it
// back. GitHub creates a review with its inline comments atomically: it either all lands or nothing does.
import { ghExec } from '../github.ts';
import { msg } from '../messages.ts';

export type Verdict = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
export const VERDICTS: readonly Verdict[] = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'];
export interface Finding { id: number; path: string; line: number; severity: 'high' | 'medium' | 'low' | 'nit'; body: string }
/** The flow the PR changes, today vs with the PR: lanes (services, the browser…) and arrows between them. */
export interface FlowStepDiff { from: string; to: string; label: string; what?: string; change?: 'added' | 'changed' | 'removed' }
export interface ReviewFlow { lanes: string[]; today: FlowStepDiff[]; next: FlowStepDiff[] }
export interface ReviewDraft {
  pr: string; verdict: Verdict; summary: string; findings: Finding[];
  flow?: ReviewFlow | null;
  /** The PR head the session reviewed (re-review when it moves). */
  head: string | null;
  posted: { at: string; url: string; head: string; verdict: Verdict; comments: number } | null;
  /** False until the session calls propose_review (the card shows "Reviewing…"). */
  proposed: boolean;
  /** The head a re-review was asked for (once per head). */
  rereview_head?: string;
  /** The PR's author, for the Reviews list (#88). */
  author?: string;
  /** Your review already on GitHub when the session proposed a follow-up (it stays your standing review until the follow-up posts). */
  last?: ReviewDraft['posted'];
}

/** A review session's name: the PR title without its conventional prefix ("feat(checkout): send x" → "send x"), #88; at most 60 characters, a session name's limit. */
export function reviewName(title: string): string {
  const t = title.replace(/^\s*\w+(\([^)]*\))?!?:\s*/, '')
    .replace(/\s*\(?\b[A-Z][A-Z0-9]+-\d+\b\)?:?/g, ' ').replace(/\s+/g, ' ').trim(); // no ticket keys: the page links the ticket
  return (t.charAt(0).toUpperCase() + t.slice(1)).slice(0, 60).trim() || title.slice(0, 60);
}
/** What Rajath approved on the card. */
export interface ReviewChoice { verdict: Verdict; body: string; findings: { id: number; body: string }[] }

const SEVERITIES = ['high', 'medium', 'low', 'nit'] as const;
/** A review session's drafts, one per PR of the ticket (#98; rows from before 11 Dec hold one draft object). */
export const parseReviews = (json: string | null): ReviewDraft[] => {
  try { const v = json ? JSON.parse(json) as ReviewDraft | ReviewDraft[] : null; return !v ? [] : Array.isArray(v) ? v : [v]; } catch { return []; }
};
export const emptyDraft = (pr: string): ReviewDraft => ({ pr, verdict: 'COMMENT', summary: '', findings: [], head: null, posted: null, proposed: false });

/** propose_review arguments → a draft; null when they don't make one. */
export function draftFrom(pr: string, args: Record<string, unknown>, head: string | null): ReviewDraft | null {
  const verdict = args.verdict as Verdict;
  if (!VERDICTS.includes(verdict) || typeof args.summary !== 'string') return null;
  const findings: Finding[] = (Array.isArray(args.findings) ? args.findings : []).flatMap((f: Record<string, unknown>, i: number) => {
    const line = Number(f?.line);
    if (typeof f?.path !== 'string' || !f.path || !Number.isInteger(line) || line <= 0 || typeof f.body !== 'string' || !f.body.trim()) return [];
    const severity = SEVERITIES.includes(f.severity as Finding['severity']) ? f.severity as Finding['severity'] : 'medium';
    return [{ id: i + 1, path: f.path, line, severity, body: f.body.trim().slice(0, 4000) }];
  });
  return { pr, verdict, summary: args.summary.trim().slice(0, 4000), findings, head, posted: null, proposed: true, flow: flowFrom(args.flow) };
}

const CHANGES = ['added', 'changed', 'removed'] as const;
/** propose_review's optional flow; steps on lanes it doesn't name are dropped. */
export function flowFrom(v: unknown): ReviewFlow | null {
  const f = v as { lanes?: unknown; today?: unknown; new?: unknown } | null;
  if (!f || !Array.isArray(f.lanes)) return null;
  const lanes = f.lanes.map(String).filter(Boolean).slice(0, 8);
  const steps = (x: unknown): FlowStepDiff[] => (Array.isArray(x) ? x : []).flatMap((s: Record<string, unknown>) => {
    const from = String(s?.from ?? ''), to = String(s?.to ?? ''), label = String(s?.label ?? '').trim();
    if (!lanes.includes(from) || !lanes.includes(to) || !label) return [];
    const change = CHANGES.includes(s.change as FlowStepDiff['change'] & string) ? s.change as FlowStepDiff['change'] : undefined;
    return [{ from, to, label: label.slice(0, 120), ...(s.what ? { what: String(s.what).slice(0, 1000) } : {}), ...(change ? { change } : {}) }];
  }).slice(0, 30);
  const today = steps(f.today), next = steps(f.new);
  return lanes.length >= 2 && (today.length || next.length) ? { lanes, today, next } : null;
}

const PR = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;
export function prParts(url: string): { repo: string; number: number } | null {
  const m = PR.exec(url);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

/** The exact body of POST /repos/{repo}/pulls/{n}/reviews for what he approved. Only ticked findings, his wording. */
export function reviewPayload(d: ReviewDraft, c: ReviewChoice, head: string) {
  const comments = c.findings.flatMap((x) => {
    const f = d.findings.find((y) => y.id === x.id);
    return f && x.body.trim() ? [{ path: f.path, line: f.line, side: 'RIGHT', body: x.body.trim() }] : [];
  });
  return { commit_id: head, event: c.verdict, body: c.body.trim(), comments };
}

type Gh = (args: string[], stdin?: string) => Promise<{ code: number; stdout: string; stderr: string }>;
const err = (r: { stderr: string; stdout: string }) => (r.stderr || r.stdout).trim().split('\n')[0].slice(0, 300);

/** Current head of the PR. */
export async function prHead(url: string, gh: Gh = ghExec): Promise<string> {
  const p = prParts(url);
  if (!p) throw new Error(msg('session.badPrUrls', { detail: '' }));
  const r = await gh(['api', `repos/${p.repo}/pulls/${p.number}`, '--jq', '.head.sha']);
  if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(r.stdout.trim())) throw new Error(err(r) || 'no head sha');
  return r.stdout.trim();
}

/**
 * Posts the review and reads it back: the review exists with this state and body, and carries exactly the approved
 * comments. Returns the review's URL.
 */
export async function postReview(d: ReviewDraft, c: ReviewChoice, gh: Gh = ghExec): Promise<{ url: string; head: string; comments: number }> {
  const p = prParts(d.pr);
  if (!p) throw new Error(msg('session.badPrUrls', { detail: '' }));
  const head = await prHead(d.pr, gh);
  const payload = reviewPayload(d, c, head);
  const r = await gh(['api', `repos/${p.repo}/pulls/${p.number}/reviews`, '--method', 'POST', '--input', '-'], JSON.stringify(payload));
  if (r.code !== 0) throw new Error(err(r) || 'GitHub refused the review');
  const made = JSON.parse(r.stdout) as { id: number; html_url: string };
  const back = await gh(['api', `repos/${p.repo}/pulls/${p.number}/reviews/${made.id}`]);
  const got = JSON.parse(back.stdout || '{}') as { state?: string; body?: string };
  const want = { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' }[c.verdict];
  const cs = await gh(['api', `repos/${p.repo}/pulls/${p.number}/reviews/${made.id}/comments`, '--jq', 'length']);
  if (back.code !== 0 || got.state !== want || (got.body ?? '').trim() !== payload.body || Number(cs.stdout.trim()) !== payload.comments.length) {
    throw new Error(msg('session.reviewReadBack', { state: got.state ?? '?', comments: cs.stdout.trim() || '?', url: made.html_url }));
  }
  return { url: made.html_url, head, comments: payload.comments.length };
}
