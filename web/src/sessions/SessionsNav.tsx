import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { registerPaletteSource } from '../palette/registry.ts';
import { Modal } from '../terminals/Modal.tsx';
import { cachedTerminals, refreshTerminals, tilde, type TerminalView } from '../terminals/store.ts';
import { toast } from '../terminals/toast.ts';
import '../terminals/terminals.css';
import { go } from '../ui.tsx';
import { QuickCheck } from '../home/HomePage.tsx';
import { NewSessionDialog } from './NewSessionDialog.tsx';

/** Opens the New session dialog from anywhere (list header, ⌘K). */
export const openNewSession = () => { window.dispatchEvent(new CustomEvent('oc:new-session')); };
/** Opens the Quick check box from anywhere (Tasks header, ⌘K). */
export const openQuickCheck = () => { window.dispatchEvent(new CustomEvent('oc:quick-check')); };

/** Sessions on the Sessions page: everything but issue sessions (on their issues), Maintainer (its own page) and the
 *  walkthrough (the PM pass: Maintainer shows it; started as "Walkthrough <date>", earlier "PM pass <date>", server/app.ts). */
export const isWalkthrough = (t: Pick<TerminalView, 'slug'>) => /^(pm-pass|walkthrough)-/.test(t.slug);
export const listed = (t: TerminalView) => !t.pinned && !t.owner_type && !isWalkthrough(t);

/** Review sessions (someone else's PR) live under Reviews; everything else under Tasks. */
export const isReview = (t: TerminalView) => !!t.review_json;
export const sessionHref = (t: Pick<TerminalView, 'id' | 'review_json'>) => `#/${t.review_json ? 'reviews' : 'sessions'}/${t.id}`;

const prCount = (t: TerminalView) => { try { return (JSON.parse(t.prs_json ?? '[]') as unknown[]).length; } catch { return 0; } };

/**
 * Context meter against the 1M window: from 400k a session starts forgetting early details, so fresh start at the
 * next natural break; at the fresh-start mark (700k) Workstation does it by itself once it's idle 10 min (10 Dec:
 * a 150k mark turned a 10-minute quick check red — one log search is ~22k).
 */
const SOON = 400_000;
export function contextLevel(c: TerminalView['context']): 'ok' | 'soon' | 'now' {
  if (!c) return 'ok';
  return c.tokens >= c.freshAt ? 'now' : c.tokens >= SOON ? 'soon' : 'ok';
}
const kTokens = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}k`);
export const CONTEXT_COLOR = { ok: 'var(--t3)', soon: 'var(--warn)', now: '#F59A9A' } as const;
export function contextTip(c: NonNullable<TerminalView['context']>): string {
  const lvl = contextLevel(c);
  return `${kTokens(c.tokens)} of context. ${lvl === 'ok' ? `Fine to keep going; refresh with handoff at a break past ${kTokens(SOON)}.` : lvl === 'soon' ? 'Getting full: refresh with handoff at the next natural break (PR up, reply posted).' : `Long: refresh with handoff now; Workstation does it by itself once it is idle 10 min (from ${kTokens(c.freshAt)}).`}`;
}
export function ContextMeter({ c }: { c: TerminalView['context'] }) {
  if (!c) return null;
  const lvl = contextLevel(c);
  return (
    <span title={contextTip(c)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: CONTEXT_COLOR[lvl] }}>
      <span style={{ width: 40, height: 4, borderRadius: 2, background: 'var(--line-strong)', overflow: 'hidden' }}>
        <span style={{ display: 'block', height: '100%', width: `${Math.min(100, (c.tokens / c.window) * 100)}%`, background: lvl === 'ok' ? 'var(--t3)' : CONTEXT_COLOR[lvl] }} />
      </span>
      <span className="mono">{kTokens(c.tokens)} / {kTokens(c.window)}</span>
      {lvl !== 'ok' && <span>{lvl === 'soon' ? 'fresh start at a break' : 'fresh start now'}</span>}
    </span>
  );
}

/** One word for the list: what the session needs or is doing. */
export function sessionState(t: TerminalView): { label: string; color: string; group: 'needs' | 'working' | 'open' | 'done' } {
  if (t.done) return { label: 'Done', color: 'var(--ok)', group: 'done' };
  if (t.status === 'stopped' || t.status === 'exited') return { label: t.status === 'exited' ? 'Exited' : 'Stopped', color: 'var(--t3)', group: 'open' };
  if (t.claude === 'asking') return { label: 'Your OK', color: 'var(--warn)', group: 'needs' };
  if (t.claude === 'working') return { label: 'Working', color: 'var(--accent)', group: 'working' };
  if (t.command === 'shell') return { label: t.status === 'running' ? 'Running' : 'Idle', color: 'var(--t3)', group: 'open' };
  const prs = prCount(t);
  return { label: `Your turn${prs ? ` · ${prs} PR${prs === 1 ? '' : 's'}` : ''}`, color: 'var(--ok)', group: 'open' };
}

/** Always mounted: ⌘K session entries and the New session dialog (`oc:new-session`). */
export function SessionsPalette() {
  const [adding, setAdding] = useState(false);
  const [quick, setQuick] = useState(false);
  useEffect(() => {
    const open = () => setAdding(true);
    const openQuick = () => setQuick(true);
    window.addEventListener('oc:new-session', open);
    window.addEventListener('oc:quick-check', openQuick);
    const off = registerPaletteSource('sessions', () => [
      { id: 'a:session-new', group: 'Actions', title: 'New session', sub: 'Claude Code in a folder — optional ticket or description', keywords: 'tmux claude shell task terminal cds dev', run: openNewSession },
      { id: 'a:quick', group: 'Actions', title: 'Quick check', sub: 'Paste a link or a question; a new session checks it', keywords: 'slack thread temp check look', run: openQuickCheck },
      { id: 'a:sessions', group: 'Sessions', title: 'All sessions', run: () => go('/sessions') },
      ...cachedTerminals().filter((t) => !t.owner_type).map((t) => ({
        id: `s:${t.id}`, group: 'Sessions' as const, title: t.name, sub: `${sessionState(t).label} · ${tilde(t.cwd)}`, keywords: `${t.tmux} ${t.jira_key ?? ''} ${t.last_line}`,
        run: () => go(t.pinned ? '/dev' : sessionHref(t).slice(1)),
      })),
    ]);
    return () => { window.removeEventListener('oc:new-session', open); window.removeEventListener('oc:quick-check', openQuick); off(); };
  }, []);
  return (
    <>
      {adding && <NewSessionDialog onClose={() => setAdding(false)} />}
      {quick && (
        <Modal title="Quick check" width={560} onClose={() => setQuick(false)}
          subtitle="Paste a Slack thread, a ticket or a question. A new session checks it and names itself.">
          <QuickCheck autoFocus placeholder="Link, ticket or question" onStarted={() => setQuick(false)} />
        </Modal>
      )}
    </>
  );
}

/** Deletes sessions: kills each one's tmux session if it runs, then removes it from the console. */
export async function deleteSessions(ids: number[]): Promise<number> {
  let n = 0;
  for (const id of ids) {
    try { await api('POST', `/api/sessions/${id}/finish`); n++; } catch (e) { toast((e as Error).message, 'danger'); }
  }
  await refreshTerminals();
  return n;
}

/** Confirm dialog for finishing one or more sessions (wrap-up, then removed). `onDeleted` runs after (e.g. leave the deleted session's page). */
export function DeleteSessionsModal({ sessions, onClose, onDeleted }: { sessions: TerminalView[]; onClose: () => void; onDeleted?: (ids: number[]) => void }) {
  const [busy, setBusy] = useState(false);
  const one = sessions.length === 1;
  const working = sessions.some((t) => t.claude === 'working');
  return (
    <Modal title={one ? `Finish ${sessions[0].name}?` : `Finish ${sessions.length} sessions?`} width={460} onClose={onClose}
      subtitle={<>{one ? 'It' : 'They'} leave{one ? 's' : ''} your screen now. Dev work wraps up first (updates the dev skill), then the session is removed{working ? '; Claude finishes its current step first' : ''}. Folders, commits and PRs stay, and the Claude conversation stays on disk (<span className="mono">claude --resume</span> still finds it).</>}>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button className="btn btn-ghost" data-autofocus onClick={onClose}>Cancel</button>
        <button className="btn" style={{ borderColor: 'rgba(242,107,107,.45)', color: '#F59A9A' }} disabled={busy}
          onClick={() => {
            setBusy(true);
            const ids = sessions.map((t) => t.id);
            void deleteSessions(ids).then((n) => { if (n) toast(n === 1 ? 'Session finished' : `${n} sessions finished`); onDeleted?.(ids); onClose(); });
          }}>{busy ? 'Finishing…' : 'Finish'}</button>
      </div>
    </Modal>
  );
}
