// One session (any folder, any command): header with what it's for, actions, then the session itself — rendered
// conversation (with its PRs) or the live terminal. Maintainer (#/dev) is the same page for the pinned session.
import { PrsPage } from '../PrsPage.tsx';
import { jiraLink } from '../team.ts';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { api } from '../api.ts';
import { Modal } from '../terminals/Modal.tsx';
import { refreshTerminals, tilde, useTerminals, type TerminalView } from '../terminals/store.ts';
import { toast } from '../terminals/toast.ts';
import { go } from '../ui.tsx';
import { SessionView } from './SessionView.tsx';
import { DeleteSessionsModal } from './SessionsNav.tsx';
import { setStar, TasksBoard } from './TasksBoard.tsx';

/** ⋯ : the rarely used session actions (10 Dec: the header had 7 buttons). */
function MoreMenu({ items }: { items: { label: string; run: () => void; danger?: boolean }[] }) {
  const [open, setOpen] = useState(false);
  return (
    <span style={{ position: 'relative' }} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <button className="btn btn-ghost" style={{ height: 28, fontSize: 14, padding: '0 10px' }} aria-label="More actions" aria-expanded={open} onClick={() => setOpen((o) => !o)}>⋯</button>
      {open && (
        <div className="card" role="menu" style={{ position: 'absolute', right: 0, top: 32, zIndex: 30, minWidth: 200, padding: 4, background: 'var(--surface-2)' }}>
          {items.map((i) => (
            <button key={i.label} role="menuitem" className="row" style={{ width: '100%', border: 0, background: 'none', textAlign: 'left', font: 'inherit', fontSize: 13, color: i.danger ? '#F59A9A' : undefined }}
              onClick={() => { setOpen(false); i.run(); }}>{i.label}</button>
          ))}
        </div>
      )}
    </span>
  );
}

export function SessionTitle({ id, kind = 'task' }: { id: number | null; kind?: 'task' | 'review' }) {
  const { terminals } = useTerminals();
  if (id == null) return <>{kind === 'review' ? 'Reviews' : 'Tasks'}</>;
  return <>{terminals?.find((t) => t.id === id)?.name ?? 'Session'}</>;
}

export function SessionPage({ id, kind = 'task' }: { id: number | null; kind?: 'task' | 'review' }) {
  const { terminals, error } = useTerminals();
  // Opening a session counts as using it: the Tasks list keeps it near the top.
  useEffect(() => { if (id != null) void api('POST', `/api/sessions/${id}/used`).catch(() => {}); }, [id]);
  if (id == null && kind === 'review') {
    return <PrsPage only="reviews" />; // #89: what's waiting for your review; open sessions are on the left
  }
  if (id == null) return <TasksBoard />;
  const t = terminals?.find((x) => x.id === id);
  if (!terminals) return <main style={{ padding: '40px 28px', color: 'var(--t3)', fontSize: 13 }}>{error ? `Can’t load sessions: ${error}` : 'Loading…'}</main>;
  if (!t) return <main style={{ padding: '40px 28px', color: 'var(--t3)', fontSize: 13 }}>This session doesn’t exist any more. <button className="btn btn-ghost" onClick={() => go('/sessions')}>All sessions</button></main>;
  return <Screen key={t.id} t={t} />;
}

function Screen({ t }: { t: TerminalView }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [ticket, setTicket] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const live = t.status !== 'stopped';
  // Fill the window below the header so the session never scrolls the page.
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const fit = () => { if (box.current) setHeight(Math.max(480, window.innerHeight - box.current.getBoundingClientRect().top - window.scrollY)); };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(document.body);
    window.addEventListener('resize', fit);
    return () => { ro.disconnect(); window.removeEventListener('resize', fit); };
  }, []);

  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    try { await fn(); await refreshTerminals(); } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(null); }
  };
  // Restart = a fresh conversation: the current one writes a handoff first, the new one reads it.
  const restart = () => act('restart', async () => {
    if (t.command === 'shell') { await api('POST', `/api/terminals/${t.id}/restart`); toast('Restarted'); return; }
    await api('POST', `/api/sessions/${t.id}/fresh-start`);
    toast('Writing a handoff, then starting a fresh conversation — this can take a few minutes');
  });
  const small: CSSProperties = { height: 28, fontSize: 12 };
  const sep = <span style={{ color: 'var(--line-strong)' }}>·</span>;
  return (
    <div ref={box} style={{ display: 'flex', flexDirection: 'column', padding: '14px 24px 16px', gap: 10, boxSizing: 'border-box', height: height ?? 'calc(100vh - 52px)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minHeight: 28, flex: 'none' }}>
        {!t.owner_type && !t.pinned && <button className="btn btn-ghost" style={{ height: 26, fontSize: 12, padding: '0 8px' }} onClick={() => go(t.review_json ? '/reviews' : '/sessions')}>← {t.review_json ? 'Reviews' : 'Tasks'}</button>}
        {t.jira_key && <>{sep}<a className="mono" href={jiraLink(t.jira_key)} target="_blank" rel="noreferrer noopener" style={{ fontSize: 12, color: 'var(--t3)' }}>{t.jira_key}</a></>}
        {!t.jira_key && !t.review_json && !t.owner_type && !t.pinned && t.command !== 'shell' && <>{sep}{ticket === null
          ? <button className="btn btn-ghost" style={{ ...small, padding: '0 6px', color: 'var(--t3)' }} onClick={() => setTicket('')}>+ Link ticket</button>
          : <form style={{ display: 'flex', gap: 4 }} onSubmit={(e) => { e.preventDefault(); void api('POST', `/api/sessions/${t.id}/ticket`, { key: ticket }).then(() => { setTicket(null); void refreshTerminals(); }, (err: Error) => toast(err.message, 'danger')); }}>
              <span className="field oc-input" style={{ width: 150, height: 26 }}><input autoFocus value={ticket} onChange={(e) => setTicket(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setTicket(null); }} placeholder="CHECKOUT-123" aria-label="Jira ticket key" spellCheck={false} /></span>
              <button className="btn" style={small} disabled={!ticket.trim()}>Link</button>
            </form>}</>}
        {t.note && <>{sep}<button className="btn btn-ghost" style={{ ...small, padding: '0 6px', color: 'var(--t3)' }} aria-expanded={noteOpen} onClick={() => setNoteOpen(!noteOpen)}>{noteOpen ? 'Hide' : 'Show'} brief</button></>}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {!t.review_json && !t.owner_type && !t.pinned && <button className="btn btn-ghost" style={{ ...small, color: t.starred_at ? 'var(--warn)' : undefined }} title={t.starred_at ? 'Unpin' : 'Pin to the top of Tasks and the sidebar'} onClick={() => void setStar(t, !t.starred_at)}>{t.starred_at ? '★ Pinned' : '☆ Pin'}</button>}
          {!t.pinned && !t.owner_type && <button className="btn" style={small} title="Wraps up (dev skill), then removes it from Workstation" onClick={() => setConfirmDelete(true)}>Finish</button>}
          {live && <button className="btn" style={small} disabled={!!busy} title={t.command === 'shell' ? 'Restarts the shell' : 'The current conversation writes a handoff, then a new one picks it up'} onClick={() => (t.command === 'shell' ? void restart() : setConfirmRestart(true))}>{busy === 'restart' ? 'Starting…' : t.command === 'shell' ? 'Restart' : 'Refresh with handoff'}</button>}
          <MoreMenu items={[
            ...(live ? [{ label: 'Open in Terminal.app', run: () => { void api('POST', `/api/terminals/${t.id}/open`).catch((e: Error) => toast(e.message, 'danger')); } }] : []),
            { label: `Copy folder path (${tilde(t.cwd)})`, run: () => { void navigator.clipboard.writeText(t.cwd).then(() => toast('Copied the folder path'), () => toast(t.cwd)); } },
            { label: 'Copy attach command', run: () => { void navigator.clipboard.writeText(t.attach).then(() => toast(`Copied: ${t.attach}`), () => toast(t.attach)); } },
            ...(live ? [{ label: 'Stop', run: () => setConfirmStop(true) }] : []),
          ]} />
        </span>
      </div>
      {noteOpen && t.note && <div className="card msg-text" style={{ padding: '10px 14px', fontSize: 13, lineHeight: '20px', color: 'var(--t2)', whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto', flex: 'none' }}>{t.note}</div>}

      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <SessionView terminalId={t.id} height="100%" terminalApp={false} />
        </div>
      </div>

      {confirmRestart && (
        <Modal title={`Refresh ${t.name} with a handoff?`} width={460} onClose={() => setConfirmRestart(false)}
          subtitle={<>Claude saves lasting lessons, writes a handoff (commits, uncommitted changes, open questions — only checkable facts), and a new conversation starts in the same folder and reads it first. The current conversation stays on disk.{t.claude === 'working' ? ' Claude is mid-step: it writes the handoff after this step.' : ''}</>}>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost" data-autofocus onClick={() => setConfirmRestart(false)}>Cancel</button>
            <button className="btn" disabled={busy === 'restart'} onClick={() => void restart().then(() => setConfirmRestart(false))}>{busy === 'restart' ? 'Starting…' : 'Refresh'}</button>
          </div>
        </Modal>
      )}
      {confirmDelete && <DeleteSessionsModal sessions={[t]} onClose={() => setConfirmDelete(false)} onDeleted={() => go(t.review_json ? '/reviews' : '/sessions')} />}
      {confirmStop && (
        <Modal title={`Stop ${t.name}?`} width={440} onClose={() => setConfirmStop(false)}
          subtitle={<>This kills the tmux session <span className="mono">{t.tmux}</span>{t.command !== 'shell' ? ' — Claude stops mid-step. Its conversation stays on disk and resumes when you send a message or press Resume.' : '.'}</>}>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost" data-autofocus onClick={() => setConfirmStop(false)}>Cancel</button>
            <button className="btn" style={{ borderColor: 'rgba(242,107,107,.45)', color: '#F59A9A' }} disabled={busy === 'stop'}
              onClick={() => void act('stop', () => api('POST', `/api/terminals/${t.id}/stop`)).then(() => setConfirmStop(false))}>{busy === 'stop' ? 'Stopping…' : 'Stop'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
