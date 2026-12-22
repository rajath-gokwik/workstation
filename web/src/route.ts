// Hash routes → pages. Pure, for tests (tests/route.test.ts).

export type Route = { view: 'home' } | { view: 'notes'; name: string | null } | { view: 'machine' } | { view: 'knowledge' } | { view: 'setup' } | { view: 'list' } | { view: 'issue'; id: number } | { view: 'guide'; parts: string[] }
  | { view: 'session'; id: number | null; kind: 'task' | 'review' } | { view: 'dev'; feedback: number | null } | { view: 'prs' } | { view: 'data'; path: string };

export function parseRoute(hash: string): Route | null {
  const h = hash.replace(/^#\/?/, '');
  const [a, b] = h.split('/');
  if (a === 'issues' && Number(b) > 0) return { view: 'issue', id: Number(b) };
  if (a === 'issues') return { view: 'list' };
  if (a === 'notes') return { view: 'notes', name: b ? decodeURIComponent(h.slice(6)) : null };
  if (a === 'machine') return { view: 'machine' };
  if (a === 'knowledge' || a === 'atlas') return { view: 'knowledge' };
  if (a === 'setup') return { view: 'setup' };
  if (a === 'guide') return { view: 'guide', parts: h.split('/').slice(1).filter(Boolean) };
  if (a === 'dev' || a === 'maintainer') return { view: 'dev', feedback: h.split('/')[1] === 'feedback' && Number(h.split('/')[2]) > 0 ? Number(h.split('/')[2]) : null };
  if (a === 'prs') return { view: 'prs' };
  if (a === 'data') return { view: 'data', path: h.slice(5) };
  if (a === 'reviews') return { view: 'session', id: Number(b) > 0 ? Number(b) : null, kind: 'review' };
  if (a === 'sessions' || a === 'terminals' || a === 'tasks') return { view: 'session', id: a === 'sessions' && Number(b) > 0 ? Number(b) : null, kind: 'task' };
  // The Feedback page became the Maintainer's queue (M2): old links land there.
  if (a === 'feedback') return { view: 'dev', feedback: Number(b) > 0 ? Number(b) : null };
  if (a === '' || a === 'home') return { view: 'home' };
  return null;
}
