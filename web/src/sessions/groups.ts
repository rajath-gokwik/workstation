// Tasks/Reviews list groups: what needs you, what's working, what you used in the last 2 days (newest first), and the
// rest folded away until opened (#90, 10 Dec).
export type Group = 'needs' | 'working' | 'recent' | 'older' | 'done';
interface T { done: number; status: string; claude: string | null; created_at: string; used_at?: string | null; resumed_at?: string | null }

export const RECENT_MS = 2 * 86_400_000;

/** When you last typed into it or opened it; before that was tracked, when it last resumed or started. */
export const usedAt = (t: T): string => t.used_at ?? t.resumed_at ?? t.created_at;

export function groupOf(t: T, now = new Date()): Group {
  if (t.done) return 'done';
  const stopped = t.status === 'stopped' || t.status === 'exited';
  if (!stopped && t.claude === 'asking') return 'needs';
  if (!stopped && t.claude === 'working') return 'working';
  return now.getTime() - Date.parse(usedAt(t)) < RECENT_MS ? 'recent' : 'older';
}
