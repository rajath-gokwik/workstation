// GitHub issues as console issues: Rajath pastes a GitHub issues link (a search like
// github.com/GoKwik/security-vulnerabilities/issues?q=is:issue+state:open+label:repo:api.getkwik.co, a repo's issue list,
// or one issue). The console reads it with `gh` (his own login; no Claude run), he ticks which issues to bring in, and
// the link is kept: every Refresh re-reads it, adds new matches and closes the ones that left it (closed or relabeled).
// Replies go back as a GitHub comment (+ close) through the approval card, read back with `gh issue view`.
import { execFile } from 'node:child_process';
import { msg } from './messages.ts';

export interface GhLink { repo: string; query: string | null; number: number | null }
export interface GhIssue { number: number; title: string; url: string; state: 'OPEN' | 'CLOSED'; createdAt: string; labels: string[]; body: string }

const REPO = /^[\w.-]+\/[\w.-]+$/;
export const GH_KEY = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
/** Default when a repo's plain issues page is pasted (GitHub shows open issues). */
const DEFAULT_QUERY = 'is:issue state:open';

/** Reads a pasted GitHub issues link. Throws a plain-words error for anything else. */
export function parseGithubLink(raw: string): GhLink {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new Error(msg('github.notALink')); }
  if (u.protocol !== 'https:' || u.hostname !== 'github.com') throw new Error(msg('github.notGithub'));
  const parts = u.pathname.split('/').filter(Boolean);
  const repo = parts.slice(0, 2).join('/');
  if (parts.length < 3 || parts[2] !== 'issues' || !REPO.test(repo)) throw new Error(msg('github.notIssues'));
  if (parts.length === 4 && /^\d+$/.test(parts[3])) return { repo, query: null, number: Number(parts[3]) };
  if (parts.length > 3) throw new Error(msg('github.subPage'));
  const q = u.searchParams.get('q')?.replace(/\s+/g, ' ').trim();
  return { repo, query: q || DEFAULT_QUERY, number: null };
}

/** The link in its canonical form (what the console stores and dedupes on). */
export function linkUrl(l: GhLink): string {
  return l.number != null ? `https://github.com/${l.repo}/issues/${l.number}` : `https://github.com/${l.repo}/issues?q=${encodeURIComponent(l.query ?? DEFAULT_QUERY)}`;
}

/** A short name for menus: "security-vulnerabilities · label:repo:api.getkwik.co". */
export function linkName(l: GhLink): string {
  const name = l.repo.split('/')[1];
  if (l.number != null) return `${name}#${l.number}`;
  const extra = (l.query ?? '').split(' ').filter((t) => t && !/^(is:issue|is:open|state:open)$/.test(t)).join(' ');
  return extra ? `${name} · ${extra}` : name;
}

export const issueExternalId = (repo: string, n: number) => `${repo}#${n}`;

// ---------- gh ----------

export type GhExec = (args: string[], stdin?: string) => Promise<{ code: number; stdout: string; stderr: string }>;
const realGh: GhExec = (args, stdin) => new Promise((resolve) => {
  const child = execFile('gh', args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0, stdout: String(stdout), stderr: String(stderr || (err ? err.message : '')) });
  });
  if (stdin != null) { child.stdin?.end(stdin); }
});
let gh: GhExec = realGh;
/** Tests install a fake (setup.ts refuses the real one). */
export function setGhExec(f: GhExec | null): void { gh = f ?? realGh; }
/** The current gh (the fake in tests). */
export const ghExec: GhExec = (args, stdin) => gh(args, stdin);

async function ghJson<T>(args: string[]): Promise<T> {
  const r = await gh(args);
  if (r.code !== 0) throw new Error(`gh: ${(r.stderr || r.stdout).trim().split('\n')[0].slice(0, 300) || `exit ${r.code}`}`);
  try { return JSON.parse(r.stdout) as T; } catch { throw new Error(msg('github.notJson')); }
}

const FIELDS = 'number,title,url,state,createdAt,labels,body';
const LIMIT = 300;
type RawIssue = { number: number; title: string; url: string; state: string; createdAt: string; labels?: { name: string }[]; body?: string };
const toIssue = (x: RawIssue): GhIssue => ({
  number: x.number, title: x.title, url: x.url, state: x.state === 'CLOSED' ? 'CLOSED' : 'OPEN', createdAt: x.createdAt,
  labels: (x.labels ?? []).map((l) => l.name), body: (x.body ?? '').slice(0, 1200),
});

/** Every issue the link matches (pull requests excluded; `gh issue list` never returns them). */
export async function fetchLink(l: GhLink): Promise<GhIssue[]> {
  if (l.number != null) return [toIssue(await ghJson<RawIssue>(['issue', 'view', String(l.number), '-R', l.repo, '--json', FIELDS]))];
  const rows = await ghJson<RawIssue[]>(['issue', 'list', '-R', l.repo, '--search', l.query ?? DEFAULT_QUERY, '--state', 'all', '--limit', String(LIMIT), '--json', FIELDS]);
  return rows.map(toIssue);
}

// ---------- replies ----------

export type GhAction = 'github_comment' | 'github_comment_close' | 'github_comment_close_not_planned';
export const GH_ACTIONS: readonly GhAction[] = ['github_comment', 'github_comment_close', 'github_comment_close_not_planned'];
export const isGhAction = (a: string): a is GhAction => (GH_ACTIONS as readonly string[]).includes(a);

export interface GhStep { what: string; args: string[]; stdin?: string }

/** The exact gh calls an approved GitHub reply makes. The text goes on stdin (--body-file -), never through a shell. */
export function ghSteps(action: GhAction, target: string, text: string): GhStep[] {
  const m = target.match(GH_KEY);
  if (!m) throw new Error(msg('github.badTarget', { target }));
  const [, repo, n] = m;
  const comment: GhStep = { what: 'Add the comment', args: ['issue', 'comment', n, '-R', repo, '--body-file', '-'], stdin: text };
  if (action === 'github_comment') return [comment];
  return [comment, { what: 'Close the issue', args: ['issue', 'close', n, '-R', repo, '--reason', action === 'github_comment_close' ? 'completed' : 'not planned'] }];
}

export async function runGhStep(s: GhStep): Promise<{ ok: boolean; detail: string }> {
  const r = await gh(s.args, s.stdin);
  return r.code === 0 ? { ok: true, detail: (r.stdout.trim().split('\n').at(-1) ?? '').slice(0, 300) || 'ok' } : { ok: false, detail: (r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}` };
}

const norm = (s: string) => s.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();

/** Reads the issue back: is the approved text among its comments, and is it open or closed. */
export async function readBackGithub(target: string, text: string): Promise<{ commentFound: boolean; state: string | null; error?: string }> {
  const m = target.match(GH_KEY);
  if (!m) return { commentFound: false, state: null, error: msg('github.badTarget', { target }) };
  try {
    const j = await ghJson<{ state: string; comments: { body: string }[] }>(['issue', 'view', m[2], '-R', m[1], '--json', 'state,comments']);
    const want = norm(text);
    return { commentFound: j.comments.some((c) => norm(c.body) === want), state: j.state };
  } catch (e) { return { commentFound: false, state: null, error: (e as Error).message }; }
}

export function githubPasses(action: GhAction, v: { commentFound: boolean; state: string | null; error?: string } | null): boolean {
  if (!v || v.error || !v.commentFound) return false;
  return action === 'github_comment' ? true : v.state === 'CLOSED';
}
