// A data source page (mockup: Data source): schema browser on the left; on the right the source's conversations with
// Claude (latest resumes, New conversation), proposed queries shown with their guard, Run (⌘↵), result grid, history.
import { toast } from '../terminals/toast.ts';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { api, subscribe } from '../api.ts';
import { age, go, hhmm, MessageView } from '../ui.tsx';
import { ResultGrid } from './ResultGrid.tsx';
import {
  accessLabel, copyText, EnvChip, fmtCount, fmtMs, greyChip, isMac, TYPE_LABEL, withoutQueryBlock,
  type ColumnInfo, type Conversation, type ConversationDetail, type Guard, type HistoryRow, type QueryResult, type RunResponse, type SourceDetail, type TableInfo,
} from './shared.tsx';

type RunState = { state: 'running' } | { state: 'done'; result: QueryResult; historyId: number } | { state: 'error'; error: string };

/** POST that returns the error body too (for the 409 confirm flow). */
async function postRaw<T>(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: T & { error?: string; needsConfirm?: boolean; confirmToken?: string } }> {
  const res = await fetch(path, { method: 'POST', headers: { authorization: `Bearer ${window.__ONCALL_TOKEN__ ?? ''}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

const EXAMPLES: Record<string, string[]> = {
  postgres: ['Which merchants have Nector loyalty configured?', 'Discount codes created in the last 7 days, newest first'],
  mysql: ['Rows added to the biggest table today', 'Latest 20 rows of the orders table'],
  redis: ['How many fe_cart keys exist right now?', 'TTL and type of one nector_coins_list key'],
  clickhouse: ['Events per hour today', 'Top 10 tables by row count'],
  mongodb: ['Latest 20 carts updated today', 'How many sessions are in the checkout_session collection?'],
  trino: ['Orders per hour for a merchant today', 'Merchants with the most COD orders this week'],
  sqlite: ['How many rows does each table have?', 'Show 20 rows from the biggest table'],
};

function QueryCard({ sourceRef, query, lang, run, onRun, onEdit, label }: {
  sourceRef: string; query: string; lang: string; run: RunState | undefined; label?: string;
  onRun: (q: string, guard: Guard | null) => void; onEdit: (q: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(query);
  const [guard, setGuard] = useState<Guard | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!editing) setDraft(query); }, [query, editing]);
  const current = editing ? draft : query;
  useEffect(() => {
    const t = setTimeout(() => {
      api<Guard>('POST', `/api/data/sources/${sourceRef}/check`, { query: current }).then(setGuard, () => setGuard(null));
    }, editing ? 300 : 0);
    return () => clearTimeout(t);
  }, [sourceRef, current, editing]);

  const commit = () => { if (draft !== query) onEdit(draft); setEditing(false); };
  const runIt = () => { if (editing) commit(); onRun(current, guard); };
  const onKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); runIt(); }
    if (e.key === 'Escape') { setDraft(query); setEditing(false); }
  };
  const bad = guard && !guard.ok;
  const write = guard?.ok && guard.needsConfirm;
  const small = { height: 28, padding: '0 10px', fontSize: 12 } as const;
  return (
    <div className="card" style={{ overflow: 'hidden' }} data-querycard>
      <div style={{ padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 8, borderBottom: '1px solid var(--line)', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: 'var(--t3)' }}>{label ? `${label} · ` : ''}{guard?.lang ?? lang}</span>
        <span style={{ fontSize: 12, color: bad ? '#F59A9A' : write ? 'var(--warn)' : 'var(--t3)', minWidth: 0 }}>· {bad ? guard.error : guard?.summary ?? 'checking…'}</span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button className="btn btn-ghost" style={small} onClick={() => (editing ? commit() : setEditing(true))}>{editing ? 'Done' : 'Edit'}</button>
          <button className="btn btn-ghost" style={small} onClick={async () => { if (await copyText(current)) { setCopied(true); setTimeout(() => setCopied(false), 900); } }}>{copied ? 'Copied' : 'Copy'}</button>
          <button onClick={runIt} className="btn btn-primary" style={{ ...small, padding: '0 12px' }} disabled={!!bad || run?.state === 'running'} title={`${isMac ? '⌘' : 'Ctrl'}↵`}>
            {run?.state === 'running' ? 'Running…' : write ? 'Run write…' : 'Run'}
          </button>
        </span>
      </div>
      {editing ? (
        <textarea value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} autoFocus spellCheck={false} aria-label="Edit query"
          style={{ display: 'block', width: '100%', boxSizing: 'border-box', minHeight: Math.min(400, 42 + draft.split('\n').length * 21), margin: 0, padding: 16, border: 0, outline: 'none', resize: 'vertical', fontFamily: 'var(--mono)', fontSize: 13, lineHeight: '21px', color: '#D6D8FF', background: '#060608' }} />
      ) : (
        <pre className="mono" onDoubleClick={() => setEditing(true)} style={{ margin: 0, padding: 16, fontSize: 13, lineHeight: '21px', color: '#D6D8FF', background: '#060608', whiteSpace: 'pre-wrap', overflowX: 'auto' }}>{query}</pre>
      )}
      {run?.state === 'error' && (
        <div role="alert" style={{ padding: '10px 14px', borderTop: '1px solid var(--line)', fontSize: 13, color: '#F59A9A', display: 'flex', gap: 12, alignItems: 'baseline' }}>
          <span style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{run.error}</span>
          {/* WS1's Report-a-problem dialog (Workstation's fault, not the query's? report it with this page's context). */}
          <button onClick={() => window.dispatchEvent(new CustomEvent('oc:report'))} style={{ flex: 'none', border: 0, background: 'none', padding: 0, fontSize: 12, color: 'var(--t3)', cursor: 'pointer' }}>Report a problem</button>
        </div>
      )}
    </div>
  );
}

function SchemaBrowser({ detail, tables, tablesErr, loading, connMs, onReload }: {
  detail: SourceDetail; tables: TableInfo[] | null; tablesErr: string | null; loading: boolean; connMs: number | null; onReload: () => void;
}) {
  const [open, setOpen] = useState<Record<string, ColumnInfo[] | 'loading' | { error: string }>>({});
  const [filter, setFilter] = useState('');
  useEffect(() => { setOpen({}); setFilter(''); }, [detail.ref]);
  const toggle = async (t: string) => {
    if (open[t]) { setOpen(({ [t]: _, ...rest }) => rest); return; }
    setOpen((o) => ({ ...o, [t]: 'loading' }));
    try {
      const cols = await api<ColumnInfo[]>('GET', `/api/data/sources/${detail.ref}/columns?table=${encodeURIComponent(t)}`);
      setOpen((o) => ({ ...o, [t]: cols }));
    } catch (e) { setOpen((o) => ({ ...o, [t]: { error: (e as Error).message } })); }
  };
  const shown = (tables ?? []).filter((t) => !filter || t.name.toLowerCase().includes(filter.toLowerCase()));
  const ok = !!tables && !tablesErr;
  const conn = loading ? 'Connecting…' : ok ? `Connected${connMs != null ? ` · ${fmtMs(connMs)}` : ''}` : "Can't connect";
  const dot = loading ? '#8C8C96' : ok ? '#5BD49A' : '#F26B6B';
  const via = detail.type === 'sqlite' ? `Local file · ${detail.db}`
    : `Your credentials${detail.has_secret ? ' · password in Keychain' : ' · no password saved'}${detail.ssh_host ? ` · via SSH tunnel (${detail.ssh_host})` : ''}`;
  return (
    <aside aria-label="Schema" style={{ flex: '1 1 220px', maxWidth: 280, minWidth: 200, borderRight: '1px solid var(--line)', padding: '24px 16px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 16, position: 'sticky', top: 0, maxHeight: 'calc(100vh - 52px)', overflow: 'auto' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <button className="btn btn-ghost" style={{ height: 26, fontSize: 12, padding: '0 8px', alignSelf: 'flex-start', marginLeft: -8 }} onClick={() => go('/data')}>← Data</button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', background: dot, boxShadow: ok ? '0 0 0 3px rgba(91,212,154,.15)' : 'none', flex: 'none' }} />
          <span style={{ fontSize: 13, color: 'var(--t2)' }}>{conn}</span>
          <button className="btn btn-ghost" onClick={() => go(`/data/${detail.ref}/edit`)} style={{ marginLeft: 'auto', height: 24, padding: '0 8px', fontSize: 12 }}>Edit</button>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <EnvChip env={detail.env} />
          <span style={greyChip}>{TYPE_LABEL[detail.type]}</span>
          <span style={greyChip}>{accessLabel(detail)}</span>
        </div>
        <div style={{ fontSize: 12, lineHeight: '18px', color: 'var(--t3)', overflowWrap: 'anywhere' }}>{via}</div>
        {tablesErr && (
          <div role="alert" style={{ fontSize: 12, lineHeight: '18px', color: '#F59A9A', overflowWrap: 'anywhere', display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
            <span>{tablesErr}</span>
            <button className="btn" style={{ height: 26, fontSize: 12 }} onClick={onReload}>Retry</button>
          </div>
        )}
      </div>
      <div style={{ height: 1, background: 'var(--line)', flex: 'none' }} />
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <span className="label">{detail.type === 'redis' ? 'Key families' : detail.type === 'mongodb' ? 'Collections' : 'Tables'}{tables ? ` · ${tables.length}` : ''}</span>
        <button className="icon-btn" onClick={onReload} aria-label="Reload schema" title="Reload schema" style={{ marginLeft: 'auto' }} disabled={loading}>
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>
        </button>
      </div>
      {(tables?.length ?? 0) > 12 && (
        <span className="field" style={{ display: 'flex', alignItems: 'center', height: 30, padding: '0 10px', marginTop: -6 }}>
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter" aria-label="Filter tables" spellCheck={false}
            style={{ flex: 1, minWidth: 0, background: 'transparent', border: 0, outline: 'none', color: 'var(--t1)', fontSize: 13, fontFamily: 'var(--sans)' }} />
        </span>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, margin: '-6px -10px 0' }}>
        {shown.map((t) => {
          const o = open[t.name];
          return (
            <div key={t.name}>
              <button className="nav" onClick={() => void toggle(t.name)} aria-expanded={!!o} style={{ height: 28, fontSize: 13 }} title={t.name}>
                <span aria-hidden="true" style={{ fontSize: 9, color: 'var(--t3)', width: 8, flex: 'none' }}>{o ? '▾' : '▸'}</span>
                <span className="mono" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: t.note === 'blocked' ? 'var(--t3)' : undefined }}>{t.name}</span>
                <span style={{ marginLeft: 'auto', fontSize: 12, color: t.note === 'blocked' ? '#F59A9A' : 'var(--t3)', flex: 'none' }}>{t.note ?? (t.rows != null ? fmtCount(t.rows) : '')}</span>
              </button>
              {o && (
                <div style={{ padding: '2px 10px 8px 28px', display: 'flex', flexDirection: 'column', gap: 1 }}>
                  {o === 'loading' && <span style={{ fontSize: 12, color: 'var(--t3)' }}>Loading…</span>}
                  {typeof o === 'object' && 'error' in o && <span style={{ fontSize: 12, color: '#F59A9A' }}>{o.error}</span>}
                  {Array.isArray(o) && o.length === 0 && <span style={{ fontSize: 12, color: 'var(--t3)' }}>No columns found</span>}
                  {Array.isArray(o) && o.map((c) => (
                    <div key={c.name} style={{ display: 'flex', gap: 8, fontSize: 12, lineHeight: '20px', minWidth: 0 }}>
                      <span className="mono" style={{ color: 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
                      <span style={{ marginLeft: 'auto', color: 'var(--t3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '50%' }} title={c.type}>{c.type}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        {tables && !shown.length && <span style={{ padding: '0 10px', fontSize: 12, color: 'var(--t3)' }}>{filter ? 'No match' : 'Nothing here'}</span>}
      </div>
    </aside>
  );
}

function HistoryPanel({ rows, onPick }: { rows: HistoryRow[]; onPick: (q: string) => void }) {
  return (
    <div className="card" style={{ padding: 6, display: 'flex', flexDirection: 'column', maxHeight: 360, overflow: 'auto' }}>
      {rows.length === 0 && <div style={{ padding: 10, fontSize: 13, color: 'var(--t3)' }}>No queries run yet.</div>}
      {rows.map((h) => (
        <button key={h.id} className="row" onClick={() => onPick(h.query)} style={{ padding: '8px 10px', gap: 12, alignItems: 'flex-start' }} title="Load into the editor">
          <span style={{ fontSize: 12, color: 'var(--t3)', flex: 'none', width: 40 }}>{hhmm(h.created_at)}</span>
          <span className="mono" style={{ flex: 1, minWidth: 0, fontSize: 12, lineHeight: '18px', color: 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.query.replace(/\s+/g, ' ')}</span>
          <span style={{ flex: 'none', fontSize: 12, color: h.status === 'ok' ? 'var(--t3)' : '#F59A9A' }}>
            {h.by_agent ? 'Claude · ' : ''}{h.status === 'ok' ? `${fmtCount(h.row_count)} rows · ${fmtMs(h.ms)}` : h.status === 'refused' ? 'refused' : 'error'}
          </span>
        </button>
      ))}
    </div>
  );
}

export function DataSourcePage({ sourceRef, onTitle }: { sourceRef: string; onTitle: (t: string) => void }) {
  const [detail, setDetail] = useState<SourceDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [tablesErr, setTablesErr] = useState<string | null>(null);
  const [tablesLoading, setTablesLoading] = useState(false);
  const [connMs, setConnMs] = useState<number | null>(null);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const [conv, setConv] = useState<ConversationDetail | null>(null);
  const [streaming, setStreaming] = useState('');
  const [runs, setRuns] = useState<Record<string, RunState>>({});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [manual, setManual] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [text, setText] = useState('');
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const convId = conv?.id ?? null;

  const loadTables = useCallback(async (fresh = false) => {
    setTablesLoading(true);
    setTablesErr(null);
    const t0 = performance.now();
    try {
      // Never spin forever: the schema query is bounded server-side, but cap the wait here too.
      const timeout = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Loading the schema took too long — try again.')), 6 * 60_000));
      setTables(await Promise.race([api<TableInfo[]>('GET', `/api/data/sources/${sourceRef}/tables${fresh ? '?fresh=1' : ''}`), timeout]));
      setConnMs(Math.round(performance.now() - t0));
    } catch (e) { setTables(null); setTablesErr((e as Error).message); } finally { setTablesLoading(false); }
  }, [sourceRef]);

  const loadConvs = useCallback(() => api<Conversation[]>('GET', `/api/data/sources/${sourceRef}/conversations`).then(setConvs, () => {}), [sourceRef]);
  const loadConv = useCallback((id: number) => api<ConversationDetail>('GET', `/api/data/conversations/${id}`).then(setConv, (e) => setErr(e.message)), []);
  const loadHistory = useCallback(() => api<HistoryRow[]>('GET', `/api/data/sources/${sourceRef}/history`).then(setHistory, () => {}), [sourceRef]);

  useEffect(() => {
    setDetail(null); setErr(null); setTables(null); setConv(null); setRuns({}); setEdits({}); setManual(null); setStreaming(''); setHistoryOpen(false);
    api<SourceDetail>('GET', `/api/data/sources/${sourceRef}`).then((d) => { setDetail(d); onTitle(d.name); }, (e) => { setErr(e.message); onTitle('Data source'); });
    void loadTables();
    void loadConvs();
    api<ConversationDetail>('GET', `/api/data/sources/${sourceRef}/conversations/latest`).then((c) => { setConv(c); void loadConvs(); }, () => {});
  }, [sourceRef, onTitle, loadTables, loadConvs]);

  useEffect(() => subscribe((e) => {
    if (e.type !== 'data' || e.conversationId == null || e.conversationId !== convId) return;
    if (e.what === 'stream' && e.text) setStreaming((s) => (s ? `${s}\n\n${e.text}` : e.text!));
    if (e.what === 'stream_end') setStreaming('');
    if (e.what === 'conversation') { void loadConv(e.conversationId); void loadConvs(); }
  }), [convId, loadConv, loadConvs]);

  useEffect(() => { if (historyOpen) void loadHistory(); }, [historyOpen, loadHistory]);
  useEffect(() => { bottomRef.current?.scrollIntoView({ block: 'end' }); }, [conv?.messages.length, streaming, manual]);

  const run = useCallback(async (key: string, query: string, guard: Guard | null) => {
    if (!detail) return;
    let confirmToken: string | undefined;
    if (guard?.ok && guard.needsConfirm) {
      if (!confirm(`This query is not a read. It will run on "${detail.name}" (${detail.env}):\n\n${query.slice(0, 1200)}\n\nRun it?`)) return;
      confirmToken = guard.confirmToken ?? undefined;
    }
    setRuns((r) => ({ ...r, [key]: { state: 'running' } }));
    let res = await postRaw<RunResponse>(`/api/data/sources/${sourceRef}/query`, { query, conversationId: convId, confirm: confirmToken });
    if (res.status === 409 && res.data.needsConfirm) {
      if (!confirm(`This query is not a read. It will run on "${detail.name}" (${detail.env}):\n\n${query.slice(0, 1200)}\n\nRun it?`)) { setRuns(({ [key]: _, ...rest }) => rest); return; }
      res = await postRaw<RunResponse>(`/api/data/sources/${sourceRef}/query`, { query, conversationId: convId, confirm: res.data.confirmToken });
    }
    setRuns((r) => ({ ...r, [key]: res.ok ? { state: 'done', result: res.data.result, historyId: res.data.historyId } : { state: 'error', error: res.data.error ?? `HTTP ${res.status}` } }));
    if (historyOpen) void loadHistory();
  }, [detail, sourceRef, convId, historyOpen, loadHistory]);

  const cards = useMemo(() => {
    const list: { key: string; query: string }[] = [];
    for (const m of conv?.messages ?? []) if (m.query) list.push({ key: `m${m.id}`, query: edits[`m${m.id}`] ?? m.query });
    if (manual != null) list.push({ key: 'manual', query: edits.manual ?? manual });
    return list;
  }, [conv?.messages, edits, manual]);

  const runLatest = useCallback(async () => {
    const t = (promptRef.current?.value ?? text).trim();
    if (document.activeElement === promptRef.current && t) {
      setEdits(({ manual: _, ...rest }) => rest);
      setManual(t);
      setText('');
      const g = await api<Guard>('POST', `/api/data/sources/${sourceRef}/check`, { query: t }).catch(() => null);
      if (g && !g.ok) { setRuns((r) => ({ ...r, manual: { state: 'error', error: g.error ?? 'Refused' } })); return; }
      void run('manual', t, g);
      return;
    }
    const last = cards.at(-1);
    if (!last) return;
    const g = await api<Guard>('POST', `/api/data/sources/${sourceRef}/check`, { query: last.query }).catch(() => null);
    if (g && !g.ok) { setRuns((r) => ({ ...r, [last.key]: { state: 'error', error: g.error ?? 'Refused' } })); return; }
    void run(last.key, last.query, g);
  }, [text, cards, sourceRef, run]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void runLatest(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [runLatest]);

  const send = async () => {
    const t = (promptRef.current?.value ?? text).trim();
    if (!t || !conv || conv.busy) return;
    setText('');
    try { await api('POST', `/api/data/conversations/${conv.id}/messages`, { text: t }); await loadConv(conv.id); }
    catch (e) { setText(t); toast((e as Error).message, 'danger'); }
  };
  const newConversation = async () => {
    try { const c = await api<ConversationDetail>('POST', `/api/data/sources/${sourceRef}/conversations`); setConv(c); setRuns({}); setEdits({}); setManual(null); void loadConvs(); promptRef.current?.focus(); }
    catch (e) { toast((e as Error).message, 'danger'); }
  };
  // ⌘K "New query in <source>": start a fresh conversation once this page is showing that source.
  const newConvRef = useRef(newConversation);
  newConvRef.current = newConversation;
  useEffect(() => {
    const w = window as { __ocNewQuery?: string };
    const take = () => { if (w.__ocNewQuery === sourceRef) { w.__ocNewQuery = undefined; void newConvRef.current(); } };
    take();
    window.addEventListener('oc:data-new-query', take);
    return () => window.removeEventListener('oc:data-new-query', take);
  }, [sourceRef]);
  const askAbout = async (historyId: number) => {
    if (!conv) return;
    try { await api('POST', `/api/data/conversations/${conv.id}/ask-results`, { historyId }); await loadConv(conv.id); }
    catch (e) { toast((e as Error).message, 'danger'); }
  };

  if (err) return <main style={{ padding: 40, color: 'var(--t3)' }}>{err}</main>;
  if (!detail) return <main style={{ padding: 40, color: 'var(--t3)' }}>Loading…</main>;

  const results = (key: string) => {
    const r = runs[key];
    if (r?.state !== 'done') return null;
    return <ResultGrid r={r.result} sourceName={detail.name} onAsk={() => void askAbout(r.historyId)} askDisabled={conv?.busy ? 'Claude is still answering' : null} />;
  };
  const msgs = conv?.messages ?? [];
  const lang = detail.type === 'redis' ? 'Redis' : detail.type === 'mongodb' ? 'MongoDB' : `SQL · ${TYPE_LABEL[detail.type].replace('Local ', '')}`;
  const ex = EXAMPLES[detail.type] ?? [];

  return (
    <div style={{ flex: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
      <SchemaBrowser detail={detail} tables={tables} tablesErr={tablesErr} loading={tablesLoading} connMs={connMs} onReload={() => void loadTables(true)} />
      <main style={{ flex: '999 1 560px', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ maxWidth: 960, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '20px 40px 56px', display: 'flex', flexDirection: 'column', gap: 22, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <label className="sr-only" htmlFor="dataconv">Conversation</label>
            <select id="dataconv" value={conv?.id ?? ''} onChange={(e) => { setRuns({}); setEdits({}); setManual(null); void loadConv(Number(e.target.value)); }}
              style={{ height: 30, maxWidth: 360, minWidth: 0, padding: '0 8px', borderRadius: 8, border: '1px solid var(--line-strong)', background: 'var(--surface-2)', color: 'var(--t2)', fontSize: 13, fontFamily: 'var(--sans)' }}>
              {conv && !convs.some((c) => c.id === conv.id) && <option value={conv.id}>{conv.title}</option>}
              {convs.map((c) => <option key={c.id} value={c.id}>{c.title} · {age(c.updated_at)}</option>)}
            </select>
            <button className="btn btn-ghost" style={{ height: 30, fontSize: 12 }} onClick={newConversation}>New conversation</button>
            <button className="btn btn-ghost" style={{ height: 30, fontSize: 12, marginLeft: 'auto' }} aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>
              {historyOpen ? 'Hide history' : 'Query history'}
            </button>
          </div>
          {historyOpen && <HistoryPanel rows={history} onPick={(q) => { setEdits(({ manual: _, ...rest }) => rest); setManual(q); setRuns(({ manual: _m, ...rest }) => rest); }} />}

          {msgs.length === 0 && !streaming && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <MessageView role="assistant" time="now" text={`Ask about ${detail.name} in plain English and I'll write the ${lang.startsWith('SQL') ? 'SQL' : lang} — you review it and press Run. Or paste a query and press ${isMac ? '⌘' : 'Ctrl'}↵.`} />
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingLeft: 38 }}>
                {ex.map((q) => <button key={q} className="btn" style={{ height: 28, fontSize: 12 }} onClick={() => { setText(q); promptRef.current?.focus(); }}>{q}</button>)}
              </div>
            </div>
          )}

          {msgs.map((m) => {
            const key = `m${m.id}`;
            if (m.role === 'user' || !m.query) return <MessageView key={m.id} role={m.role} text={m.role === 'assistant' ? m.text : m.text} time={hhmm(m.created_at)} />;
            const body = withoutQueryBlock(m.text, m.query);
            return (
              <div key={m.id} style={{ display: 'flex', gap: 12 }}>
                <span style={{ width: 26, height: 26, borderRadius: '50%', flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 600, background: 'linear-gradient(140deg,#B9BDFF,#7C82F2)', color: '#0B0B12' }}>C</span>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <span style={{ fontSize: 13, lineHeight: '20px' }}><span style={{ fontWeight: 500 }}>Claude</span> <span style={{ color: 'var(--t3)', fontSize: 12 }}>{hhmm(m.created_at)}</span></span>
                  {body && <div className="msg-text" style={{ fontSize: 15, lineHeight: '25px', color: 'var(--prose)' }}>{body}</div>}
                  <QueryCard sourceRef={sourceRef} query={edits[key] ?? m.query} lang={lang} run={runs[key]} onRun={(q, g) => void run(key, q, g)} onEdit={(q) => setEdits((e) => ({ ...e, [key]: q }))} />
                  {results(key)}
                </div>
              </div>
            );
          })}
          {streaming && <MessageView role="assistant" text={streaming} time="now" />}
          {conv?.busy && !streaming && <MessageView role="assistant" text="Thinking…" time="now" />}

          {manual != null && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 38 }}>
              <QueryCard sourceRef={sourceRef} label="Your query" query={edits.manual ?? manual} lang={lang} run={runs.manual} onRun={(q, g) => void run('manual', q, g)} onEdit={(q) => setEdits((e) => ({ ...e, manual: q }))} />
              {results('manual')}
            </div>
          )}
          <div ref={bottomRef} />

          <div className="field" style={{ marginTop: 'auto' }}>
            <label htmlFor="dataask" className="sr-only">Describe a query</label>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '14px 14px 10px' }}>
              <span aria-hidden="true" className="mono" style={{ color: 'var(--accent)', fontSize: 13, lineHeight: '20px' }}>❯</span>
              <textarea ref={promptRef} id="dataask" value={text} onChange={(e) => setText(e.target.value)} placeholder="describe what you want to know, or paste a query" spellCheck={false}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); void send(); } }}
                style={{ flex: 1, minHeight: 40, background: 'transparent', border: 0, resize: 'none', outline: 'none', color: 'var(--t1)', caretColor: 'var(--accent)', fontFamily: 'var(--mono)', fontSize: 13, lineHeight: '20px' }} />
            </div>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: '8px 14px 10px', fontSize: 12, lineHeight: '16px', color: 'var(--t3)' }}>
              <span>{detail.name} · {accessLabel(detail)}</span>
              <span className="mono" style={{ fontSize: 11 }}>{conv?.session_id ? `session ${conv.session_id.slice(0, 4)}` : 'new session'}</span>
              <span style={{ marginLeft: 'auto' }}><span className="kbd">↵</span> generate</span>
              <span><span className="kbd">{isMac ? '⌘' : 'Ctrl'}↵</span> run</span>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
