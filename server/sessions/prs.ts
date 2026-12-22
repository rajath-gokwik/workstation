// Pull requests a session reported (report_prs): state, CI and review via `gh pr view --json`, polled while open.
// A check that also fails on the PR's base branch doesn't count as failing (`base`): org-wide checks (semgrep, tests,
// trivy-fs, lint) fail on releases/stable too, which flagged 11 of 40 open PRs for nothing (10 Dec).
import { execFile } from 'node:child_process';
import { ghExec } from '../github.ts';
import { team } from '../team.ts';
import { branchesToCheck, spotOf, type PrSpot } from './route.ts';

export interface PrView {
  url: string; title: string | null; state: 'OPEN' | 'MERGED' | 'CLOSED' | null; draft: boolean; author?: string; author_login?: string | null;
  /** When it merged or closed (a session is auto-marked done only if that's after you last used it). */
  settled_at?: string | null;
  /** fail = failing here but not on the base branch; base = failing on the base branch too (not the PR's doing). */
  checks: { pass: number; fail: number; pending: number; base: number }; review: string | null; checked_at: string | null; error: string | null;
  /** Your own latest review, when no commit came after it (Reviews: done on your side, 21 Dec). */
  you?: 'APPROVED' | 'CHANGES_REQUESTED' | null;
  /** Where it stands on the team's route to prod (null without a route). */
  spot?: PrSpot | null;
}

export const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export const emptyPr = (url: string, error: string | null = null): PrView =>
  ({ url, title: null, state: null, draft: false, checks: { pass: 0, fail: 0, pending: 0, base: 0 }, review: null, checked_at: error ? new Date().toISOString() : null, error });

type PrJson = { latestReviews?: { author?: { login?: string }; state?: string; submittedAt?: string }[]; commits?: { committedDate?: string }[]; headRefOid?: string; mergeCommit?: { oid?: string } | null; comments?: { body?: string; createdAt?: string }[]; author?: { login?: string; name?: string }; mergedAt?: string | null; closedAt?: string | null; title?: string; state?: string; isDraft?: boolean; reviewDecision?: string; baseRefName?: string; statusCheckRollup?: { name?: string; context?: string; conclusion?: string; state?: string; status?: string }[] };
const FAILED = ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'];
const verdict = (c: NonNullable<PrJson['statusCheckRollup']>[number]) => (c.conclusion || c.state || c.status || '').toUpperCase();

/** `gh pr view --json` → what the page shows; `baseFailing` = check names failing on the base branch. Pure, for tests. */
export function parsePrJson(url: string, raw: string, baseFailing: Set<string> = new Set(), me: string | null = null): PrView {
  const j = JSON.parse(raw) as PrJson;
  const lastCommit = (j.commits ?? []).map((c) => c.committedDate ?? '').sort().pop() ?? '';
  const mine = me ? (j.latestReviews ?? []).find((x) => x.author?.login === me) : undefined;
  const you = mine && (mine.state === 'APPROVED' || mine.state === 'CHANGES_REQUESTED') && (mine.submittedAt ?? '') >= lastCommit ? mine.state : null;
  const checks = { pass: 0, fail: 0, pending: 0, base: 0 };
  for (const c of j.statusCheckRollup ?? []) {
    const v = verdict(c);
    if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(v)) checks.pass++;
    else if (FAILED.includes(v)) checks[baseFailing.has(c.name || c.context || '') ? 'base' : 'fail']++;
    else checks.pending++;
  }
  const state = j.state === 'OPEN' || j.state === 'MERGED' || j.state === 'CLOSED' ? j.state : null;
  return { url, title: j.title ?? null, state, draft: !!j.isDraft, settled_at: j.mergedAt || j.closedAt || null, author: j.author?.name || j.author?.login || '', author_login: j.author?.login ?? null, checks, review: j.reviewDecision || null, you, checked_at: new Date().toISOString(), error: null };
}

export async function readPr(url: string): Promise<PrView> {
  const route = team().route ?? [];
  const r = await ghExec(['pr', 'view', url, '--json', `title,state,isDraft,reviewDecision,statusCheckRollup,author,baseRefName,mergedAt,closedAt,latestReviews,commits${route.length ? ',headRefOid,mergeCommit,comments' : ''}`]);
  if (r.code !== 0) return emptyPr(url, r.stderr.trim().split('\n')[0]?.slice(0, 200) || 'gh failed');
  let j: PrJson;
  try { j = JSON.parse(r.stdout) as PrJson; } catch { return emptyPr(url, 'unreadable gh output'); }
  const repo = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\//.exec(url)?.[1];
  const failing = (j.statusCheckRollup ?? []).some((c) => FAILED.includes(verdict(c)));
  const view = parsePrJson(url, r.stdout, failing && repo && j.baseRefName ? await baseFailing(repo, j.baseRefName) : undefined, j.latestReviews?.length ? await viewer() : null);
  if (!route.length || !repo) return view;
  const sha = (j.state === 'MERGED' ? j.mergeCommit?.oid : j.headRefOid) ?? null;
  const contains = new Set<string>();
  for (const b of sha ? branchesToCheck(route, view.state, j.mergedAt ?? null) : []) if (await inBranch(repo, b, sha!)) contains.add(b);
  const comments = (j.comments ?? []).map((c) => ({ body: c.body ?? '', createdAt: c.createdAt ?? '' }));
  return { ...view, spot: spotOf(route, { state: view.state, base: j.baseRefName ?? null, sha, comments, contains }) };
}

/** Your GitHub login, read once (null if gh can't say). */
let login: Promise<string | null> | null = null;
let known: string | null = null;
const viewer = () => (login ??= ghExec(['api', 'user', '-q', '.login']).then((r) => (r.code === 0 && /^[\w-]+$/.test(r.stdout.trim()) && r.stdout.trim()) || null, () => null).then((v) => { if (!v) login = null; known = v; return v; }));
/** Your login if already read (starts the read otherwise): PRs someone else opened default to the others' role. */
export const myLogin = (): string | null => { if (!known) void viewer(); return known; };

/** Whether `branch` already holds `sha` (compare says the commit is behind or identical); cached 10 min. A missing branch → no. */
const inCache = new Map<string, { at: number; yes: Promise<boolean> }>();
function inBranch(repo: string, branch: string, sha: string): Promise<boolean> {
  const key = `${repo}@${branch}@${sha}`;
  const hit = inCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.yes;
  const yes = ghExec(['api', `repos/${repo}/compare/${encodeURIComponent(branch)}...${sha}`, '--jq', '.status']).then((x) => x.code === 0 && /^(behind|identical)$/.test(x.stdout.trim()));
  inCache.set(key, { at: Date.now(), yes });
  return yes;
}

/**
 * Check names failing on a branch: its newest of the last 10 commits that ran CI (merge commits often run none),
 * commit statuses + check runs; cached 10 min per repo and branch.
 */
const baseCache = new Map<string, { at: number; names: Promise<Set<string>> }>();
function baseFailing(repo: string, branch: string): Promise<Set<string>> {
  const key = `${repo}@${branch}`;
  const hit = baseCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.names;
  const lines = (x: { code: number; stdout: string }) => (x.code === 0 ? x.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : []);
  const names = (async () => {
    const shas = lines(await ghExec(['api', `repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=10`, '--jq', '.[].sha']));
    for (const sha of shas) {
      // Each line: "<state> <name>"; a commit with no lines ran no CI.
      const [st, cr] = await Promise.all([
        ghExec(['api', `repos/${repo}/commits/${sha}/status`, '--jq', '.statuses[] | "\\(.state) \\(.context)"']),
        ghExec(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--jq', '.check_runs[] | "\\(.conclusion) \\(.name)"']),
      ]);
      const ran = [...lines(st), ...lines(cr)];
      if (!ran.length) continue;
      return new Set(ran.filter((l) => /^(failure|error|timed_out|cancelled|action_required|startup_failure) /.test(l)).map((l) => l.slice(l.indexOf(' ') + 1)));
    }
    return new Set<string>();
  })();
  baseCache.set(key, { at: Date.now(), names });
  return names;
}
/** Tests start with an empty base-branch cache. */
export function clearBaseCache(): void { baseCache.clear(); }

export function parsePrList(json: string | null): string[] {
  try { const a = JSON.parse(json ?? '[]'); return Array.isArray(a) ? a.filter((u): u is string => typeof u === 'string') : []; } catch { return []; }
}

/** Opens a URL in the default browser (PR links). Only https GitHub URLs. */
let opener = (url: string): void => { execFile('open', [url], { timeout: 10_000 }, () => {}); };
/** Tests replace the opener (setup.ts records URLs instead): a test must never open Rajath's browser. */
export function setBrowserOpener(fn: (url: string) => void): void { opener = fn; }
export function openInBrowser(url: string): void {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url)) return;
  opener(url);
}
