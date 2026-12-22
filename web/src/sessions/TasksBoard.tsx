// Tasks page (21 Dec): Pinned (☆, kept at the top and in the sidebar) · Active (touched in the last 2 days, needs you
// first) · Shelf (older, folded). No closed state: a session stays until you finish it (× on a row or Finish on its page: wrap-up, then removed).
import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { api } from '../api.ts';
import { refreshTerminals, useTerminals, type TerminalView } from '../terminals/store.ts';
import { toast } from '../terminals/toast.ts';
import { age, go } from '../ui.tsx';
import { groupOf, usedAt } from './groups.ts';
import { DeleteSessionsModal, isReview, listed, openNewSession, openQuickCheck, sessionHref, sessionState } from './SessionsNav.tsx';
import './sessions.css';

/** A task's name without the ticket key or a pasted link (the key shows on its own). */
export const taskName = (t: Pick<TerminalView, 'name' | 'jira_key'>) => {
  const n = t.name.replace(/^[A-Z][A-Z0-9]+-\d+\s*·\s*/, '').replace(/\s*\(?[A-Z][A-Z0-9]+-\d+\)?\s*$/, '').trim();
  return /^https?:\/\//.test(n) ? (t.jira_key ?? n) : n || t.name;
};
export const starred = (ts: TerminalView[] | null) => (ts ?? []).filter((t) => listed(t) && !isReview(t) && t.starred_at).sort((a, b) => a.starred_at!.localeCompare(b.starred_at!));

export async function setStar(t: TerminalView, on: boolean) {
  try { await api('POST', `/api/sessions/${t.id}/star`, { on }); await refreshTerminals(); } catch (e) { toast((e as Error).message, 'danger'); }
}

const ORDER = { needs: 0, working: 1, recent: 2 } as const;

function useOpen(t: TerminalView) {
  const open = () => go(sessionHref(t).slice(1));
  return {
    role: 'link', tabIndex: 0, onClick: (e: MouseEvent) => { if (!(e.target as HTMLElement).closest('a,button')) open(); },
    onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); },
  };
}

function Star({ t }: { t: TerminalView }) {
  const on = !!t.starred_at;
  return <button className="icon-btn task-star" data-on={on || undefined} aria-label={on ? `Unpin ${t.name}` : `Pin ${t.name}`} title={on ? 'Unpin' : 'Pin to the top and the sidebar'}
    onClick={() => void setStar(t, !on)}>{on ? '★' : '☆'}</button>;
}

function state(t: TerminalView) {
  const s = sessionState(t);
  const label = s.group === 'open' && (t.status === 'stopped' || t.status === 'exited') ? age(usedAt(t)) : s.label;
  return { ...s, label, color: s.group === 'needs' ? 'var(--warn)' : s.group === 'working' ? 'var(--accent)' : 'var(--t3)' };
}

function Card({ t }: { t: TerminalView }) {
  const s = state(t);
  return (
    <div className="task-card" {...useOpen(t)} title={t.name}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span className="ses-dot" style={{ background: sessionState(t).color }} />
        <span className="mono" style={{ fontSize: 11, color: 'var(--t3)', whiteSpace: 'nowrap' }}>{t.jira_key ?? ''}</span>
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 12, color: s.color, whiteSpace: 'nowrap' }}>{s.label}</span>
        <Star t={t} />
      </div>
      <div style={{ fontSize: 14, lineHeight: '20px', fontWeight: 500, color: 'var(--t1)', overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{taskName(t)}</div>
    </div>
  );
}

function Row({ t, onDelete }: { t: TerminalView; onDelete: () => void }) {
  const s = state(t);
  return (
    <div className="task-row" {...useOpen(t)} title={t.name} data-dim={t.done || undefined}>
      <span className="ses-dot" style={{ background: sessionState(t).color }} />
      <span className="mono" style={{ fontSize: 11, color: 'var(--t3)' }}>{t.jira_key ?? (t.quick_at ? 'quick check' : '')}</span>
      <span style={{ color: 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{taskName(t)}</span>
      <span style={{ fontSize: 12, textAlign: 'right', color: s.color, whiteSpace: 'nowrap' }}>{s.label}</span>
      <Star t={t} />
      <button className="icon-btn task-del" aria-label={`Finish ${t.name}`} title="Finish: wrap up, then remove" onClick={onDelete}>×</button>
    </div>
  );
}

export function TasksBoard() {
  const { terminals, error } = useTerminals();
  const [deleting, setDeleting] = useState<TerminalView[] | null>(null);
  const [shelfOpen, setShelfOpen] = useState(false);
  const all = (terminals ?? []).filter((t) => listed(t) && !isReview(t));
  const pinned = starred(terminals).filter((t) => !t.done);
  const rest = all.filter((t) => !pinned.includes(t));
  const g = (t: TerminalView) => groupOf(t);
  const active = rest.filter((t) => g(t) in ORDER).sort((a, b) => ORDER[g(a) as keyof typeof ORDER] - ORDER[g(b) as keyof typeof ORDER] || usedAt(b).localeCompare(usedAt(a)));
  const shelf = rest.filter((t) => g(t) === 'older').sort((a, b) => usedAt(b).localeCompare(usedAt(a)));
  const row = (t: TerminalView) => <Row key={t.id} t={t} onDelete={() => setDeleting([t])} />;
  const fold = (label: string, n: number, open: boolean, set: (v: boolean) => void) =>
    <button className="task-fold" aria-expanded={open} onClick={() => set(!open)}>{open ? '▾' : '▸'} {label} · {n}</button>;
  return (
    <main className="tasks">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ flex: 1 }} />
        <button className="btn btn-ghost" onClick={openQuickCheck}>+ Quick</button>
        <button className="btn" onClick={openNewSession}>+ New</button>
      </div>
      {!terminals ? <div style={{ color: 'var(--t3)', fontSize: 13 }}>{error ? `Can’t load sessions: ${error}` : 'Loading…'}</div> : <>
        <section>
          <h2 className="task-h">Pinned</h2>
          {pinned.length ? <div className="task-cards">{pinned.map((t) => <Card key={t.id} t={t} />)}</div>
            : <div style={{ fontSize: 13, color: 'var(--t3)' }}>☆ a session to keep it here and in the sidebar.</div>}
        </section>
        <section>
          <h2 className="task-h">Active · last 2 days</h2>
          {active.length ? active.map(row) : <div style={{ fontSize: 13, color: 'var(--t3)' }}>Nothing touched in the last 2 days.</div>}
        </section>
        {shelf.length > 0 && <section>{fold('Shelf: not opened in 2+ days', shelf.length, shelfOpen, setShelfOpen)}{shelfOpen && shelf.map(row)}</section>}
      </>}
      {deleting && <DeleteSessionsModal sessions={deleting} onClose={() => setDeleting(null)} />}
    </main>
  );
}
