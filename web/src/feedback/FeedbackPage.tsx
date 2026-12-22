import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { useTerminals } from '../terminals/store.ts';
import { toast } from '../terminals/toast.ts';
import { age, Chip, go } from '../ui.tsx';
import { Md } from '../render/render.tsx';
import { KIND_LABEL, noteTitle, notifyFeedbackChanged, STATUS_LABEL, type FeedbackDetail, type FeedbackStatus } from './store.ts';
import '../terminals/terminals.css';

const TONE: Record<FeedbackStatus, 'warn' | 'accent' | 'ok' | 'grey'> = { open: 'warn', in_progress: 'accent', fixed: 'ok', wontfix: 'grey' };

/** Sends items to the Maintainer terminal; returns true when it was typed in. */
export async function fixWithConsoleDev(ids: number[]): Promise<boolean> {
  try {
    await api('POST', '/api/feedback/fix', { ids });
    toast(`Sent ${ids.map((i) => `#${i}`).join(', ')} to the Maintainer terminal`);
    return true;
  } catch (e) { toast((e as Error).message, 'danger'); return false; }
  finally { void notifyFeedbackChanged(); }
}

export function FeedbackItemPage({ id }: { id: number }) {
  const [d, setD] = useState<FeedbackDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { terminals } = useTerminals();
  const dev = terminals?.find((t) => t.slug === 'console-dev');
  const load = useCallback(() => api<FeedbackDetail>('GET', `/api/feedback/${id}`).then(setD, (e) => setErr((e as Error).message)), [id]);
  useEffect(() => { void load(); const t = setInterval(load, 15_000); return () => clearInterval(t); }, [load]);

  const setStatus = async (status: FeedbackStatus) => {
    setBusy(true);
    try { await api('POST', `/api/feedback/${id}/status`, { status }); await load(); void notifyFeedbackChanged(); }
    catch (e) { toast((e as Error).message, 'danger'); }
    finally { setBusy(false); }
  };
  const fix = async () => { setBusy(true); await fixWithConsoleDev([id]); await load(); setBusy(false); };
  const copyPath = async () => { if (!d) return; try { await navigator.clipboard.writeText(d.file_path); toast('Copied the file path'); } catch { toast(d.file_path); } };

  const back = (
    <button className="btn btn-ghost" style={{ padding: '0 8px', marginLeft: -8, alignSelf: 'flex-start' }} onClick={() => go('/dev')}>
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
      Maintainer
    </button>
  );
  if (!d) return <main style={{ maxWidth: 880, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '28px 40px', display: 'flex', flexDirection: 'column', gap: 16 }}>{back}<span style={{ fontSize: 13, color: 'var(--t3)' }}>{err ?? 'Loading…'}</span></main>;

  const open = d.status === 'open' || d.status === 'in_progress';
  const title = noteTitle(d.note);
  return (
    <main style={{ maxWidth: 880, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '28px 40px 64px', display: 'flex', flexDirection: 'column', gap: 20 }}>
      {back}
      <header style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <Chip label={STATUS_LABEL[d.status]} tone={TONE[d.status]} />
          <span style={{ fontSize: 12, color: 'var(--t3)' }}>
            #{d.id} · {KIND_LABEL[d.kind] ?? d.kind}{d.occurrences > 1 ? ` · seen ${d.occurrences} times` : ''} · {age(d.created_at)} ago
            {d.route ? <> · <a href={d.route} style={{ color: 'var(--t3)' }}>{d.route}</a></> : null}
          </span>
        </div>
        <h2 style={{ margin: 0, fontSize: 22, lineHeight: '30px', fontWeight: 600, letterSpacing: '-.018em', overflowWrap: 'anywhere' }}>{title}</h2>
        {d.fix_sha && <div style={{ fontSize: 13, color: 'var(--t2)' }}>Fixed in <span className="mono" style={{ color: '#5BD49A' }}>{d.fix_sha}</span></div>}
        {d.status === 'in_progress' && <div style={{ fontSize: 13, color: 'var(--t2)' }}>The Maintainer terminal is on it. It marks this fixed with the commit when it’s done.</div>}
      </header>

      {d.note.trim() !== title && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="label">Full note</span>
          <Md text={d.note} />
        </section>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {open && <button className="btn btn-primary" disabled={busy} onClick={fix}>{d.status === 'in_progress' ? 'Send to Maintainer again' : 'Fix with Maintainer'}</button>}
        {dev && <button className="btn" onClick={() => go("/dev")}>Open Maintainer</button>}
        {open && <button className="btn btn-ghost" disabled={busy} onClick={() => setStatus('wontfix')}>Won’t fix</button>}
        {!open && <button className="btn btn-ghost" disabled={busy} onClick={() => setStatus('open')}>Reopen</button>}
        <button className="btn btn-ghost" style={{ marginLeft: 'auto' }} onClick={copyPath} title={d.file_path}>Copy file path</button>
      </div>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span className="label">Context sent to Maintainer <span className="mono" style={{ fontWeight: 400 }}>{d.file_path.replace(/^\/Users\/[^/]+/, '~')}</span></span>
        <pre className="raw" style={{ maxHeight: 'none' }}>{d.context ?? 'The context file is missing.'}</pre>
      </section>
    </main>
  );
}
