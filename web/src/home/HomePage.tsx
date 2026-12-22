// Home: only what needs you now, one row per item, newest first. Every row opens the page that owns it; a gate can be
// answered in place. The list comes from /api/home (server/home.ts) and reloads on every issue/session event.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, subscribe } from '../api.ts';
import { toast } from '../terminals/toast.ts';
import { age, Chip, go, hhmm } from '../ui.tsx';

export interface HomeRow { key: string; kind: 'gate' | 'reply' | 'review' | 'ci' | 'test' | 'waiting' | 'machine'; title: string; sub: string | null; at: string; href: string; terminal: number | null }
export interface HomeData { rows: HomeRow[]; cleared_at: string | null }

const TAG: Record<HomeRow['kind'], { label: string; tone: 'warn' | 'accent' | 'grey' | 'ok' | 'danger' }> = {
  gate: { label: 'Gate', tone: 'warn' }, reply: { label: 'Reply', tone: 'accent' }, review: { label: 'Review', tone: 'accent' },
  ci: { label: 'CI', tone: 'danger' }, test: { label: 'Test', tone: 'danger' }, waiting: { label: 'Your turn', tone: 'grey' }, machine: { label: 'Machine', tone: 'warn' },
};

/** Home's rows, shared by the page and the sidebar badge: reloads on events, and every 30 s for Machine. */
export function useHome(): HomeData | null {
  const [data, setData] = useState<HomeData | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(() => { void api<HomeData>('GET', '/api/home').then(setData, () => {}); }, []);
  useEffect(() => {
    load();
    const soon = () => { if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(load, 300); };
    const off = subscribe((e) => { if (e.type === 'issue' || e.type === 'session' || e.type === 'status') soon(); });
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 30_000);
    return () => { off(); clearInterval(t); };
  }, [load]);
  return data;
}

/** Paste a link, key or sentence → a new session checks it (it names itself). */
export function QuickCheck({ autoFocus, onStarted, placeholder = 'Quick check: paste a Slack thread, a ticket or a question, then Enter' }: { autoFocus?: boolean; onStarted?: () => void; placeholder?: string }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const start = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try { const t = await api<{ id: number }>('POST', '/api/sessions/quick', { text }); setText(''); onStarted?.(); go(`/sessions/${t.id}`); }
    catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(false); }
  };
  return (
    <div style={{ display: 'flex', gap: 8 }}>
      <input id="quick-check" data-autofocus={autoFocus || undefined} className="input" style={{ flex: 1, height: 36 }} value={text} disabled={busy} autoComplete="off"
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void start(); }} />
      <button className="btn btn-primary" style={{ height: 36 }} disabled={busy || !text.trim()} onClick={() => void start()}>{busy ? 'Starting…' : 'Check'}</button>
    </div>
  );
}

export function HomePage({ data }: { data: HomeData | null }) {
  const [busy, setBusy] = useState<string | null>(null);
  const answer = async (r: HomeRow, allow: boolean) => {
    setBusy(r.key);
    try { await api('POST', `/api/sessions/${r.terminal}/answer`, { allow }); } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(null); }
  };
  const rows = data?.rows ?? [];
  return (
    <main style={{ maxWidth: 980, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '40px 40px 48px', display: 'flex', flexDirection: 'column', gap: 20 }}>
      <QuickCheck />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 28, lineHeight: '36px', fontWeight: 600, letterSpacing: '-.028em' }}>
          {!data ? 'Loading…' : rows.length ? `Needs you · ${rows.length}` : 'Nothing needs you.'}
        </h2>
      </div>
      {data && !rows.length && (
        <div style={{ fontSize: 14, color: 'var(--t2)' }}>{data.cleared_at ? `Last item cleared ${hhmm(data.cleared_at)} (${age(data.cleared_at)} ago).` : 'Gates, ready replies, review requests, failing CI and tests, and machine warnings show here.'}</div>
      )}
      {rows.length > 0 && (
        <div className="card" style={{ padding: 4 }}>
          {rows.map((r) => (
            <div key={r.key} role="button" tabIndex={0} className="row" onClick={() => go(r.href.slice(1))} onKeyDown={(e) => { if (e.key === 'Enter') go(r.href.slice(1)); }}>
              <span style={{ width: 76, flex: 'none', display: 'flex' }}><Chip {...TAG[r.kind]} /></span>
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 14, lineHeight: '20px', fontWeight: 500, color: 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</span>
                {r.sub && <span style={{ fontSize: 13, lineHeight: '18px', color: 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.sub}</span>}
              </span>
              <span style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 8 }} onClick={(e) => e.stopPropagation()}>
                {r.kind === 'gate' && r.terminal != null && <>
                  <button className="btn btn-primary" style={{ height: 28 }} disabled={busy === r.key} onClick={() => void answer(r, true)}>Allow</button>
                  <button className="btn" style={{ height: 28 }} disabled={busy === r.key} onClick={() => void answer(r, false)}>Deny</button>
                </>}
                <span style={{ width: 32, textAlign: 'right', fontSize: 12, color: 'var(--t3)' }}>{age(r.at)}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </main>
  );
}
