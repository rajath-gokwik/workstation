// Terminal list shared by the sidebar, the page title and the terminal pages: one poll for all of them.
import { useEffect, useState } from 'react';
import { api } from '../api.ts';

export type CommandKind = 'claude-bypass' | 'claude' | 'shell';
export type TerminalStatus = 'running' | 'idle' | 'exited' | 'stopped';

export interface TerminalView {
  id: number; slug: string; name: string; cwd: string; command: CommandKind; pinned: number; created_at: string; updated_at: string;
  tmux: string; attach: string; status: TerminalStatus; activity_at: number | null; last_line: string; clients: number; program: string | null;
  /** v3: Claude session id (resumed after restarts), owner (issue/task sessions live on their pages), screen state. */
  claude_session_id: string | null; owner_type: 'issue' | null; owner_id: number | null; resumed_at: string | null;
  claude: 'working' | 'asking' | 'idle' | null;
  /** How full the Claude conversation is, against the fresh-start mark (sessions.autoFreshTokens). */
  context?: { tokens: number; window: number; freshAt: number } | null;
  note: string | null; jira_key: string | null; prs_json: string | null; review_json: string | null; quick_at?: string | null; used_at?: string | null; starred_at?: string | null; done: number;
}

export interface Folder { path: string; label: string; group: 'recent' | 'repo' | 'home' }

let list: TerminalView[] | null = null;
let error: string | null = null;
const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let inflight: Promise<void> | null = null;

const notify = () => { for (const s of subs) s(); };

/** The last loaded list (palette, Guide). */
export const cachedTerminals = (): TerminalView[] => list ?? [];

/** Re-reads the list now (after create / restart / stop). */
export function refreshTerminals(): Promise<void> {
  inflight ??= api<TerminalView[]>('GET', '/api/terminals')
    .then((l) => { list = l; error = null; }, (e) => { error = (e as Error).message; })
    .finally(() => { inflight = null; notify(); });
  return inflight;
}

export function useTerminals(): { terminals: TerminalView[] | null; error: string | null } {
  const [, force] = useState(0);
  useEffect(() => {
    const s = () => force((n) => n + 1);
    subs.add(s);
    if (!timer) {
      void refreshTerminals();
      // Status (running/idle) and the last line change on their own: poll while the page is visible.
      timer = setInterval(() => { if (document.visibilityState === 'visible') void refreshTerminals(); }, 5000);
    }
    return () => {
      subs.delete(s);
      if (!subs.size && timer) { clearInterval(timer); timer = null; }
    };
  }, []);
  return { terminals: list, error };
}

export const STATUS_LABEL: Record<TerminalStatus, string> = { running: 'Running', idle: 'Idle', exited: 'Exited', stopped: 'Stopped' };
export const STATUS_COLOR: Record<TerminalStatus, string> = { running: '#5BD49A', idle: '#8C8C96', exited: '#F0B35A', stopped: '#5E5E68' };

const HOME_RE = /^\/Users\/[^/]+/;
export const tilde = (p: string) => p.replace(HOME_RE, '~');
