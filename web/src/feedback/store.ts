// Feedback list shared by the sidebar count and the Feedback page.
import { useEffect, useState } from 'react';
import { api } from '../api.ts';

export type FeedbackStatus = 'open' | 'in_progress' | 'fixed' | 'wontfix';
export interface FeedbackItem {
  id: number; created_at: string; updated_at: string; source: 'manual' | 'auto'; kind: string;
  route: string | null; entity_type: string | null; entity_id: number | null; note: string;
  status: FeedbackStatus; fix_sha: string | null; occurrences: number; last_seen_at: string;
}
export interface FeedbackDetail extends FeedbackItem { file_path: string; context: string | null }

/** The note's first non-empty line (heading marks dropped), for list rows and headings. */
export function noteTitle(note: string): string {
  return (note.split('\n').find((l) => l.trim()) ?? '').replace(/^#+\s+/, '').trim();
}

let data: { items: FeedbackItem[]; open: number } | null = null;
let error: string | null = null;
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

export function notifyFeedbackChanged(): Promise<void> {
  return api<{ items: FeedbackItem[]; open: number }>('GET', '/api/feedback')
    .then((d) => { data = d; error = null; }, (e) => { error = (e as Error).message; })
    .finally(() => { for (const s of subs) s(); });
}

export function useFeedback() {
  const [, force] = useState(0);
  useEffect(() => {
    const s = () => force((n) => n + 1);
    subs.add(s);
    if (!timer) {
      void notifyFeedbackChanged();
      // Auto-reports and the dev session's `feedback.sh fixed` change it from outside the page.
      timer = setInterval(() => { if (document.visibilityState === 'visible') void notifyFeedbackChanged(); }, 15_000);
    }
    return () => { subs.delete(s); if (!subs.size && timer) { clearInterval(timer); timer = null; } };
  }, []);
  return { items: data?.items ?? null, open: data?.open ?? 0, error };
}

export const KIND_LABEL: Record<string, string> = {
  manual: 'You', wrapup: 'From a wrap-up', run_failed: 'Run failed', policy_failed: 'Policy failed', parse_failed: 'Unreadable output', crash_restart: 'Crash restart',
};
export const STATUS_LABEL: Record<FeedbackStatus, string> = { open: 'Open', in_progress: 'In progress', fixed: 'Fixed', wontfix: 'Won’t fix' };
