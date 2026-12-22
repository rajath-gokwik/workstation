// Data landing (#/data, #129 21 Dec): one lane per source over 24 h / 7 days. Each lane shows its env and health, a
// bar per time slot (queries, failures on top) and its latest query; hovering the lanes sweeps a cursor across all of
// them and the right column reads out that slot (#135: no separate feed of latest queries, each lane has its own). Live:
// every query publishes a `data/query` event. Data: GET /api/data/activity.
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { api, subscribe } from '../api.ts';
import { age, go, hhmm } from '../ui.tsx';
import { ENV_TONE, fmtCount, fmtMs, TYPE_LABEL, type HistoryRow, type SourceView, type SourcesResponse } from './shared.tsx';
import './data.css';

interface Hour { ref: string; hour: string; ok: number; err: number }
type Recent = Omit<HistoryRow, 'kind' | 'truncated'> & { source_ref: string };
interface Activity { hours: Hour[]; recent: Recent[] }

const H = 36e5;
const RANGES = { '24h': { days: 1, bin: 1 }, '7d': { days: 7, bin: 3 } } as const;
type Range = keyof typeof RANGES;

/** Who ran it: a person on the page, the page's data chat, or a session's data_query. */
const who = (r: Pick<Recent, 'by_agent' | 'conversation_id'>) => (!r.by_agent ? 'You' : r.conversation_id != null ? 'Data chat' : 'Session');
const result = (r: Recent) => (r.status === 'ok' ? `${fmtCount(r.row_count)} ${r.row_count === 1 ? 'row' : 'rows'} · ${fmtMs(r.ms)}` : r.status === 'refused' ? 'refused' : 'error');
const oneLine = (q: string) => q.replace(/\s+/g, ' ').trim();

function useActivity(days: number) {
  const [data, setData] = useState<Activity | null>(null);
  const load = useCallback(() => api<Activity>('GET', `/api/data/activity?days=${days}`).then(setData, () => {}), [days]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = subscribe((e) => { if (e.type === 'data' && e.what === 'query') { clearTimeout(t); t = setTimeout(() => void load(), 1200); } });
    return () => { off(); clearTimeout(t); };
  }, [load]);
  return data;
}

function Health({ s }: { s: SourceView }) {
  const h = s.health;
  const [color, tip] = !h ? ['var(--t3)', 'Not used since Workstation started'] : h.ok ? ['var(--ok)', `Connected ${hhmm(h.at)}`]
    : ['var(--danger)', `Can't connect: ${h.error ?? ''}`];
  return <span className="dh-health" style={{ background: color }} title={tip} data-ok={h?.ok || undefined} />;
}

function Ident({ s }: { s: SourceView }) {
  const [, fg] = ENV_TONE[s.env] ?? ENV_TONE.local;
  const down = s.health && !s.health.ok;
  return (
    <div className="dh-ident">
      <div className="dh-name"><Health s={s} /><span>{s.name}</span></div>
      <div className="dh-sub">
        {down ? <span style={{ color: '#F59A9A' }}>can't connect{s.health!.last_ok_at ? ` · worked ${hhmm(s.health!.last_ok_at)}` : ''}</span>
          : <><span>{TYPE_LABEL[s.type]}</span><span style={{ color: fg }}>{s.env === 'prod' ? 'prod · read-only' : s.env}</span>
            {s.ssh_host && <span title={`SSH tunnel via ${s.ssh_host}`}>tunnel</span>}
</>}
      </div>
    </div>
  );
}

export function DataHome({ sources }: { sources: SourcesResponse | null }) {
  const [range, setRange] = useState<Range>('7d');
  const { days, bin } = RANGES[range];
  const act = useActivity(days);
  const [hover, setHover] = useState<number | null>(null);
  const list = sources?.sources ?? [];

  // Slots ending with the current hour, `bin` hours each.
  const n = (days * 24) / bin;
  const end = Math.floor(Date.now() / H) * H + H;
  const start = end - days * 24 * H;
  const slots = useMemo(() => {
    const by = new Map<string, { ok: number; err: number }[]>();
    for (const h of act?.hours ?? []) {
      const i = Math.floor((Date.parse(`${h.hour}:00:00Z`) - start) / (bin * H));
      if (i < 0 || i >= n) continue;
      const lane = by.get(h.ref) ?? Array.from({ length: n }, () => ({ ok: 0, err: 0 }));
      lane[i].ok += h.ok; lane[i].err += h.err;
      by.set(h.ref, lane);
    }
    return by;
  }, [act, start, bin, n]);
  const max = Math.max(1, ...[...slots.values()].flatMap((l) => l.map((s) => s.ok + s.err)));
  const totals = (act?.hours ?? []).reduce((t, h) => ({ q: t.q + h.ok + h.err, err: t.err + h.err }), { q: 0, err: 0 });

  const latest = (ref: string) => act?.recent.find((r) => r.source_ref === ref);
  const lastAt = (ref: string) => { const r = latest(ref); return r ? Date.now() - Date.parse(r.created_at) : Infinity; };

  const ticks = range === '24h'
    ? Array.from({ length: 5 }, (_, k) => { const d = new Date(start); d.setHours(Math.ceil(d.getHours() / 6) * 6 + k * 6, 0, 0, 0); return d.getTime(); })
      .filter((t) => t > start && t < end).map((t) => ({ t, label: new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }) }))
    : Array.from({ length: 7 }, (_, k) => { const d = new Date(start + k * 24 * H); d.setHours(24, 0, 0, 0); return d.getTime(); })
      .filter((t) => t < end).map((t) => ({ t, label: new Date(t).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' }) }));
  const x = (t: number) => `${((t - start) / (end - start)) * 100}%`;
  const slotLabel = (i: number) => {
    const a = new Date(start + i * bin * H), b = new Date(start + (i + 1) * bin * H);
    const t = (d: Date) => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
    return `${range === '7d' ? `${a.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })} ` : ''}${t(a)}–${t(b)}`;
  };
  const track = useRef<HTMLDivElement>(null);
  const onMove = (e: MouseEvent) => {
    const r = track.current?.getBoundingClientRect();
    if (!r) return;
    const i = Math.floor(((e.clientX - r.left) / r.width) * n);
    setHover(i >= 0 && i < n ? i : null);
  };

  return (
    <main className="dh">
      <div className="dh-top">
        {act && <div className="dh-stats">
          <span><b>{fmtCount(totals.q)}</b> queries</span>
          {totals.err > 0 && <span><b style={{ color: '#F59A9A' }}>{fmtCount(totals.err)}</b> failed</span>}
        </div>}
        <span style={{ flex: 1 }} />
        <div className="dh-seg" role="radiogroup" aria-label="Range">
          {(Object.keys(RANGES) as Range[]).map((r) => <button key={r} role="radio" aria-checked={r === range} onClick={() => { setRange(r); setHover(null); }}>{r === '24h' ? '24 h' : '7 days'}</button>)}
        </div>
        <button className="btn" onClick={() => go('/data/new')}>+ Add source</button>
      </div>

      {!sources ? <div className="dh-none">Loading…</div> : !list.length ? (
        <div className="dh-none">No data sources yet. Add a database with your own read-only credentials; sessions query it with data_query.</div>
      ) : (
        <section className="dh-lanes" onMouseLeave={() => setHover(null)} aria-label="Sources">
          <div className="dh-axis">
            <span />
            <div className="dh-ticks" ref={track}>
              {ticks.map((k) => <span key={k.t} style={{ left: x(k.t) }}>{k.label}</span>)}
              {hover != null && <span className="dh-at" style={{ left: `${((hover + 0.5) / n) * 100}%` }}>{slotLabel(hover)}</span>}
            </div>
            <span className="dh-col">{hover != null ? 'In this slot' : 'Latest'}</span>
          </div>
          {list.map((s) => {
            const lane = slots.get(s.ref);
            const r = latest(s.ref);
            const h = hover != null ? lane?.[hover] : null;
            return (
              <div key={s.ref} className="dh-lane" role="link" tabIndex={0} onClick={() => go(`/data/${s.ref}`)} onKeyDown={(e) => { if (e.key === 'Enter') go(`/data/${s.ref}`); }}>
                <Ident s={s} />
                <div className="dh-track" onMouseMove={onMove}>
                  {lane?.map((v, i) => v.ok + v.err > 0 && (
                    <i key={i} className="dh-bar" data-on={hover === i || undefined} style={{ left: `${(i / n) * 100}%`, width: `calc(${100 / n}% - 2px)`, height: `${Math.max(8, Math.sqrt((v.ok + v.err) / max) * 100)}%`, animationDelay: `${(i / n) * 400}ms` }}>
                      {v.err > 0 && <b style={{ height: `${(v.err / (v.ok + v.err)) * 100}%` }} />}
                    </i>
                  ))}
                  {hover != null && <span className="dh-cursor" style={{ left: `${((hover + 0.5) / n) * 100}%` }} />}
                  {lastAt(s.ref) < 2 * 60_000 && <span className="dh-live" title="Queried in the last 2 minutes" />}
                </div>
                <div className="dh-last">
                  {hover != null ? (h && h.ok + h.err ? <><span className="dh-read">{fmtCount(h.ok + h.err)} {h.ok + h.err === 1 ? 'query' : 'queries'}</span>{h.err > 0 && <span style={{ color: '#F59A9A' }}>{fmtCount(h.err)} failed</span>}</> : <span className="dh-q">—</span>)
                    : r ? <><span className="dh-q mono" title={r.query}>{oneLine(r.query)}</span><span className="dh-meta">{who(r)} · {age(r.created_at)} · <span style={{ color: r.status === 'ok' ? undefined : '#F59A9A' }}>{result(r)}</span></span></>
                    : <span className="dh-q">{act ? 'No queries yet' : ''}</span>}
                </div>
              </div>
            );
          })}
        </section>
      )}

    </main>
  );
}
