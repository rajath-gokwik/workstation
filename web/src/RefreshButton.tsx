// Header Refresh: one click checks everything (Jira, #health, #fire and every imported GitHub link); the ▾ menu lists
// each source with when it last synced, and a click checks just that one (10 Dec: no checkboxes, no "only" buttons).
// Below the sources: "Add Jira ticket…" (one ticket, off oncall) and "Import from GitHub…" (ImportDialog).
import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { checkingLabel, REFRESH_SOURCES, type RefreshRow } from './display.ts';
import { ImportDialog } from './ImportDialog.tsx';
import { openAddJira } from './JiraImportDialog.tsx';
import { toast } from './terminals/toast.ts';
import type { AppState } from './types.ts';
import { hhmm } from './ui.tsx';

/** Opens the Import from GitHub dialog from anywhere (Issues page, ⌘K). */
export const openImport = () => window.dispatchEvent(new Event('oc:import'));

/** One check now: everything when `sources` is left out, else only those (feed ids or "link:<id>"). */
export async function refreshSources(sources?: string[]): Promise<void> {
  await api('POST', '/api/refresh', sources?.length ? { sources } : {});
}

export function RefreshButton({ state, onDone }: { state: AppState | null; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    const on = () => setImporting(true);
    window.addEventListener('oc:import', on);
    return () => window.removeEventListener('oc:import', on);
  }, []);
  const rows: (RefreshRow & { at: string | null; error?: string | null; link?: boolean })[] = [
    ...REFRESH_SOURCES.map((s) => ({ ...s, at: state?.cursors.find((c) => c.source === s.id)?.last_success_at ?? null })),
    ...(state?.links ?? []).map((l) => ({ id: `link:${l.id}`, name: l.name, at: l.last_sync_at, error: l.last_error, link: true })),
  ];
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open]);

  const ticking = !!state?.watcher.ticking;
  const disabled = !state || ticking;
  const run = async (sources?: string[]) => {
    setOpen(false);
    try { await refreshSources(sources); } catch (e) { toast((e as Error).message, 'danger'); }
    onDone();
  };

  return (
    <div ref={box} style={{ position: 'relative', display: 'flex' }}>
      <button onClick={() => void run()} className="btn" disabled={disabled} title={`Check ${REFRESH_SOURCES.map((r) => r.name).join(', ')}${rows.length > 3 ? ' and the imported GitHub links' : ''} once`}
        style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>
        {ticking ? checkingLabel(state?.watcher.tickingSources, rows) : 'Refresh'}
      </button>
      <button className="btn" disabled={disabled} aria-haspopup="dialog" aria-expanded={open} aria-label="Choose what to refresh"
        title="Check only some sources" onClick={() => setOpen((o) => !o)}
        style={{ borderTopLeftRadius: 0, borderBottomLeftRadius: 0, marginLeft: -1, padding: '0 7px' }}>
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {open && (
        <div className="card" role="dialog" aria-label="Choose what to refresh"
          style={{ position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 30, width: 300, padding: 8, background: 'var(--surface-2)', display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={{ fontSize: 11, color: 'var(--t3)', padding: '4px 8px 6px' }}>Check one now</div>
          {rows.map((r, n) => (
            <div key={r.id}>
              {r.link && !rows[n - 1]?.link && <div style={{ fontSize: 11, color: 'var(--t3)', padding: '8px 8px 4px' }}>GitHub links</div>}
              <button className="btn btn-ghost" style={{ width: '100%', height: 30, fontSize: 13, display: 'flex', gap: 8 }} title={r.error ?? `Check ${r.name} now`} onClick={() => void run([r.id])}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{r.name}</span>
                <span style={{ fontSize: 11, color: r.error ? 'var(--danger, #F07A7A)' : 'var(--t3)', marginLeft: 'auto', flex: 'none' }}>{r.error ? 'failed' : r.at ? `synced ${hhmm(r.at)}` : 'never synced'}</span>
              </button>
            </div>
          ))}
          <div style={{ borderTop: '1px solid var(--line)', margin: '8px -8px 0', padding: '6px 8px 0' }}>
            <button className="btn btn-ghost" style={{ width: '100%', justifyContent: 'flex-start', fontSize: 13 }} onClick={() => { setOpen(false); openAddJira(); }}>Add Jira ticket…</button>
            <button className="btn btn-ghost" style={{ width: '100%', justifyContent: 'flex-start', fontSize: 13 }} onClick={() => { setOpen(false); setImporting(true); }}>Import from GitHub…</button>
          </div>
        </div>
      )}
      {importing && <ImportDialog links={state?.links ?? []} onClose={() => setImporting(false)} onDone={onDone} />}
    </div>
  );
}
