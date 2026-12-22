// Import from GitHub: paste an issues link (a search, a repo's issues, or one issue) → the console reads it with gh →
// tick which open issues come in → each queues for its own session: findings first, then a fix PR. The link is
// kept: every Refresh re-reads it (new matches come in, ones closed on GitHub close here). Server: /api/links/*.
import { useState } from 'react';
import { api } from './api.ts';
import { Modal } from './terminals/Modal.tsx';
import { toast } from './terminals/toast.ts';
import type { LinkInfo } from './types.ts';
import { go, hhmm } from './ui.tsx';

interface PreviewIssue { number: number; title: string; url: string; state: 'OPEN' | 'CLOSED'; labels: string[]; created_at: string; issue_id: number | null }
interface Preview { url: string; name: string; repo: string; query: string | null; issues: PreviewIssue[]; link_id: number | null }

/** Labels worth a glance in a long list (severity first); the rest are on GitHub. */
const shortLabels = (ls: string[]) => [...ls.filter((l) => /^sev:/.test(l)), ...ls.filter((l) => /^status:/.test(l))].slice(0, 2);

export function ImportDialog({ links, onClose, onDone }: { links: LinkInfo[]; onClose: () => void; onDone: () => void }) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<null | 'read' | 'import'>(null);
  const [error, setError] = useState<string | null>(null);
  const [p, setP] = useState<Preview | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());

  const read = async (link = url) => {
    if (!link.trim()) return;
    setBusy('read'); setError(null); setP(null);
    try {
      const r = await api<Preview>('POST', '/api/links/preview', { url: link });
      setP(r);
      setPicked(new Set(r.issues.filter((i) => i.state === 'OPEN' && i.issue_id == null).map((i) => i.number)));
    } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  const doImport = async () => {
    if (!p) return;
    setBusy('import'); setError(null);
    try {
      const r = await api<{ added: number }>('POST', '/api/links/import', { url: p.url, numbers: [...picked] });
      toast(r.added ? `Imported ${r.added} issue${r.added === 1 ? '' : 's'} from ${p.name}` : `Saved ${p.name}; nothing new to import`);
      onDone(); onClose(); go('/issues');
    } catch (e) { setError((e as Error).message); setBusy(null); }
  };
  const stop = async (l: LinkInfo) => {
    try { await api('DELETE', `/api/links/${l.id}`); toast(`Stopped syncing ${l.name}; its issues stay`); onDone(); } catch (e) { toast((e as Error).message, 'danger'); }
  };

  const open = p?.issues.filter((i) => i.state === 'OPEN') ?? [];
  const fresh = open.filter((i) => i.issue_id == null);
  const toggle = (n: number) => setPicked((s) => { const x = new Set(s); if (x.has(n)) x.delete(n); else x.add(n); return x; });

  return (
    <Modal title="Import from GitHub" width={640} onClose={onClose}
      subtitle="Paste a GitHub issues link — a search, a repo's issues, or one issue. Each issue you tick gets its own session: it verifies the finding, shows it here, then proposes a fix PR for your yes.">
      <div style={{ display: 'flex', gap: 8 }}>
        <span className="field oc-input" style={{ flex: 1 }}>
          <input data-autofocus value={url} placeholder="https://github.com/OWNER/REPO/issues?q=is%3Aissue+state%3Aopen+label%3A…" autoComplete="off" spellCheck={false}
            onChange={(e) => setUrl(e.target.value)}
            onPaste={(e) => { const t = e.clipboardData.getData('text'); if (t.trim()) { e.preventDefault(); setUrl(t.trim()); void read(t.trim()); } }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void read(); } }} />
        </span>
        <button className="btn" disabled={!url.trim() || !!busy} onClick={() => void read()}>{busy === 'read' ? 'Reading…' : 'Read link'}</button>
      </div>
      {error && <div role="alert" style={{ fontSize: 13, color: 'var(--danger, #F07A7A)' }}>{error}</div>}

      {p && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 13 }}>
            <span style={{ fontWeight: 600 }}>{p.name}</span>
            <span style={{ color: 'var(--t3)' }}>{open.length} open{fresh.length < open.length ? ` · ${open.length - fresh.length} already here` : ''}{p.link_id != null ? ' · link already saved' : ''}</span>
            {fresh.length > 0 && (
              <span style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} onClick={() => setPicked(new Set(fresh.map((i) => i.number)))}>All</button>
                <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} onClick={() => setPicked(new Set())}>None</button>
              </span>
            )}
          </div>
          <div role="list" style={{ maxHeight: 320, overflowY: 'auto', border: '1px solid var(--line)', borderRadius: 8 }}>
            {open.length === 0 && <div style={{ padding: 12, fontSize: 13, color: 'var(--t3)' }}>No open issues match this link.</div>}
            {open.map((i) => {
              const here = i.issue_id != null;
              return (
                <label key={i.number} role="listitem" title={i.title}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 10px', borderBottom: '1px solid var(--line)', fontSize: 13, cursor: here ? 'default' : 'pointer', opacity: here ? 0.55 : 1 }}>
                  <input type="checkbox" disabled={here} checked={here || picked.has(i.number)} onChange={() => toggle(i.number)} />
                  <span className="mono" style={{ color: 'var(--t3)', flex: 'none', fontSize: 12 }}>#{i.number}</span>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{i.title}</span>
                  {here ? <span style={{ flex: 'none', fontSize: 11, color: 'var(--t3)' }}>already here</span>
                    : shortLabels(i.labels).map((l) => <span key={l} style={{ flex: 'none', fontSize: 11, color: 'var(--t3)' }}>{l}</span>)}
                </label>
              );
            })}
          </div>
          <div style={{ fontSize: 12, lineHeight: '18px', color: 'var(--t3)' }}>
            They investigate on their own, a few at a time (the next starts as one finishes), watcher on or off. The link is
            kept: Refresh adds new matches and closes the ones closed on GitHub. Issues you leave unticked are never added later.
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn btn-primary" disabled={!!busy || (!picked.size && p.link_id != null)} onClick={() => void doImport()}>
              {busy === 'import' ? 'Importing…' : picked.size ? `Import ${picked.size} issue${picked.size === 1 ? '' : 's'}` : 'Save the link only'}
            </button>
          </div>
        </div>
      )}

      {!p && links.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div className="label" style={{ fontSize: 11 }}>Imported links · re-read on every Refresh</div>
          {links.map((l) => (
            <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, padding: '4px 0' }}>
              <a href={l.url} target="_blank" rel="noreferrer noopener" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.name}</a>
              <span style={{ fontSize: 11, color: l.last_error ? 'var(--danger, #F07A7A)' : 'var(--t3)' }} title={l.last_error ?? undefined}>
                {l.issues} issue{l.issues === 1 ? '' : 's'} · {l.last_error ? 'last read failed' : l.last_sync_at ? `synced ${hhmm(l.last_sync_at)}` : 'not synced'}
              </span>
              <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} onClick={() => { setUrl(l.url); void read(l.url); }}>Pick more</button>
              <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} title="Stop re-reading this link; its issues stay" onClick={() => void stop(l)}>Stop syncing</button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
