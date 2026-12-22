// Sidebar footer: three aligned rows — Claude 5-hour, Claude 7-day, Mac memory — each a label, a thin bar and a
// number; bars stay quiet until 80% (amber) / 95% (red). The Claude rows open the usage panel (#133): plan, both
// windows, and exact tokens from the local transcripts priced at API list rates; Mem opens Machine.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import type { AppState } from '../types.ts';
import { hhmm, resetsLabel } from '../ui.tsx';

const pctOf = (v: number | null | undefined) => (v == null ? null : Math.round(v));

interface Resources { memUsedPct: number | null }

function useResources(): Resources | null {
  const [r, setR] = useState<Resources | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => { if (document.visibilityState === 'visible') api<Resources>('GET', '/api/resources').then((v) => { if (alive) setR(v); }, () => {}); };
    load();
    const t = setInterval(load, 10_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  return r;
}

/** One footer row: label · bar · value. Neutral until warnAt, amber, then red at redAt. */
function Row({ label, pct, warnAt = 80, redAt = 95 }: { label: string; pct: number | null; warnAt?: number; redAt?: number }) {
  const p = pct ?? 0;
  const color = p >= redAt ? 'var(--danger)' : p >= warnAt ? 'var(--warn)' : 'var(--t3)';
  return (
    <span className="oc-urow">
      <span className="oc-urow-label">{label}</span>
      <span className="oc-urow-bar"><span style={{ width: `${Math.min(100, p)}%`, background: color }} /></span>
      <span className="oc-urow-val" style={{ color: p >= warnAt ? color : 'var(--t2)' }}>{pct == null ? '—' : `${pct}%`}</span>
    </span>
  );
}

// ---- usage panel ----
type Range = 'today' | '7d' | '30d';
interface Tally { in: number; out: number; write: number; read: number; total: number; cost: number; unpriced: number }
interface Details {
  plan: { name: string | null; limits: string | null; extraUsage: string | null } | null;
  pricesAsOf: string; scanning: boolean; scannedAt: number | null;
  summary: {
    ranges: Record<Range, { totals: Tally; models: (Tally & { model: string })[]; sessions: (Tally & { name: string; workstation: boolean })[] }>;
    daily: { day: string; total: number; cost: number }[];
  } | null;
}
const RANGES: [Range, string][] = [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days']];

const tokens = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));
const usd = (n: number) => (n >= 100 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`);

function Window({ label, pct, note }: { label: string; pct: number | null; note: string }) {
  const color = (pct ?? 0) >= 95 ? 'var(--danger)' : (pct ?? 0) >= 80 ? 'var(--warn)' : 'var(--accent)';
  return (
    <div className="oc-up-win">
      <div className="oc-up-win-top"><span>{label}</span><b>{pct == null ? '—' : `${pct}%`}</b></div>
      <div className="oc-up-bar"><span style={{ width: `${Math.min(100, pct ?? 0)}%`, background: color }} /></div>
      <div className="oc-up-note">{note}</div>
    </div>
  );
}

/** 30 daily bars of API-equivalent cost; the chosen range is bright, hover shows the day. */
function Daily({ days, from }: { days: { day: string; total: number; cost: number }[]; from: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(...days.map((d) => d.cost), 1);
  const h = hover == null ? null : days[hover];
  const day = (s: string) => new Date(`${s}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  return (
    <div className="oc-up-chart">
      <div className="oc-up-chart-head">
        <span>Daily cost if billed by API · 30 days</span>
        <span className="oc-up-tip">{h ? <>{day(h.day)} · <b>{usd(h.cost)}</b> · {tokens(h.total)} tokens</> : `peak ${usd(max)}`}</span>
      </div>
      <div className="oc-up-bars" onMouseLeave={() => setHover(null)}>
        {days.map((d, i) => (
          <div key={d.day} className="oc-up-col" onMouseEnter={() => setHover(i)} aria-label={`${d.day}: ${usd(d.cost)}`}>
            <span style={{ height: `${Math.max(d.cost > 0 ? 2 : 0, (d.cost / max) * 100)}%`, background: i >= from ? 'var(--accent)' : 'rgba(142,149,255,.28)', opacity: hover == null || hover === i ? 1 : 0.6 }} />
          </div>
        ))}
      </div>
      <div className="oc-up-axis"><span>{day(days[0].day)}</span><span>Today</span></div>
    </div>
  );
}

function Rows({ title, rows }: { title: string; rows: { name: string; cost: number; total: number; dim?: boolean }[] }) {
  const max = Math.max(...rows.map((r) => r.cost), 0.0001);
  return (
    <div className="oc-up-list">
      <div className="oc-up-h">{title}</div>
      {rows.length === 0 && <div className="oc-up-note">Nothing in this range</div>}
      {rows.map((r) => (
        <div key={r.name} className="oc-up-row" title={`${r.name}: ${tokens(r.total)} tokens · ${usd(r.cost)} if billed by API`}>
          <span className="oc-up-row-name" style={{ color: r.dim ? 'var(--t3)' : 'var(--t2)' }}>{r.name}</span>
          <span className="oc-up-row-val">{usd(r.cost)}</span>
          <span className="oc-up-row-bar"><span style={{ width: `${(r.cost / max) * 100}%`, background: r.dim ? 'var(--t3)' : undefined }} /></span>
        </div>
      ))}
    </div>
  );
}

function Panel({ u, onClose }: { u: AppState['usage'] | undefined; onClose: () => void }) {
  const [d, setD] = useState<Details | null>(null);
  const [range, setRange] = useState<Range>('7d');
  useEffect(() => {
    let alive = true; let t: ReturnType<typeof setTimeout>;
    const load = () => api<Details>('GET', '/api/usage/details').then((v) => { if (!alive) return; setD(v); if (v.scanning) t = setTimeout(load, 3000); }, () => {});
    load();
    return () => { alive = false; clearTimeout(t); };
  }, []);
  const five = pctOf(u?.five_hour ? u.five_hour.utilization * 100 : null);
  const seven = pctOf(u?.seven_day ? u.seven_day.utilization * 100 : null);
  const s = d?.summary;
  const r = s?.ranges[range];
  const from = range === 'today' ? 29 : range === '7d' ? 23 : 0;
  const plan = d?.plan;
  const sessions = r ? [...r.sessions.filter((x) => x.workstation).slice(0, 5), ...r.sessions.filter((x) => !x.workstation)] : [];
  return (
    <div className="card oc-up" role="dialog" aria-label="Claude usage">
      <div className="oc-up-head">
        <div>
          <div className="oc-up-title">{plan?.name ?? 'Claude usage'}</div>
          <div className="oc-up-note">{[plan?.limits, plan?.extraUsage].filter(Boolean).join(' · ') || 'Plan not found in ~/.claude.json'}</div>
        </div>
        <button className="btn btn-ghost oc-up-x" onClick={onClose} aria-label="Close">×</button>
      </div>

      <div className="oc-up-wins">
        <Window label="5-hour window" pct={five} note={resetsLabel(u?.five_hour?.resetsAt ?? null) || 'No runs yet'} />
        <Window label="7-day window" pct={seven}
          note={`${resetsLabel(u?.seven_day?.resetsAt ?? null) || 'No runs yet'}${u ? ` · Workstation runs ${Math.round(u.consoleSevenDayShare * 100)}%` : ''}`} />
        {u?.codex && <Window label="Codex 30-day" pct={pctOf(u.codex.usedPercent)} note={resetsLabel(u.codex.resetsAt) || ''} />}
      </div>

      <div className="oc-up-seg" role="tablist">
        {RANGES.map(([k, label]) => <button key={k} role="tab" aria-selected={range === k} className={range === k ? 'on' : ''} onClick={() => setRange(k)}>{label}</button>)}
      </div>

      {!s || !r ? (
        <div className="oc-up-empty">{d?.scanning || !d ? 'Reading your Claude Code transcripts…' : 'No transcripts found in ~/.claude/projects'}</div>
      ) : (
        <>
          <div className="oc-up-hero">
            <div><div className="oc-up-big">{usd(r.totals.cost)}</div><div className="oc-up-note">if billed by API, at list prices</div></div>
            <div><div className="oc-up-big">{tokens(r.totals.total)}</div><div className="oc-up-note">tokens</div></div>
            <dl className="oc-up-kinds">
              <dt>Output</dt><dd>{tokens(r.totals.out)}</dd>
              <dt>Input</dt><dd>{tokens(r.totals.in)}</dd>
              <dt>Cache write</dt><dd>{tokens(r.totals.write)}</dd>
              <dt>Cache read</dt><dd>{tokens(r.totals.read)}</dd>
            </dl>
          </div>
          <Daily days={s.daily} from={from} />
          <div className="oc-up-cols">
            <Rows title="By model" rows={r.models.map((m) => ({ name: m.model, cost: m.cost, total: m.total }))} />
            <Rows title="By session" rows={sessions.map((x) => ({ name: x.name, cost: x.cost, total: x.total, dim: !x.workstation }))} />
          </div>
        </>
      )}
      <div className="oc-up-foot">
        From local transcripts · API list prices of {d?.pricesAsOf ?? '—'}{d?.scannedAt ? ` · read ${hhmm(new Date(d.scannedAt).toISOString())}` : ''}{d?.scanning && s ? ' · refreshing' : ''}
      </div>
    </div>
  );
}

export function UsageButton({ usage: u }: { usage: AppState['usage'] | undefined }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open]);
  const five = pctOf(u?.five_hour ? u.five_hour.utilization * 100 : null);
  const seven = pctOf(u?.seven_day ? u.seven_day.utilization * 100 : null);
  const fmt = (p: number | null) => (p == null ? '—' : `${p}%`);
  const res = useResources();
  return (
    <div ref={box} style={{ position: 'relative' }}>
      {open && <Panel u={u} onClose={() => setOpen(false)} />}
      <button className="oc-usage" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}
        title={`Claude 5-hour ${fmt(five)} · 7-day ${fmt(seven)} — click for plan, tokens and cost`}>
        <Row label="5h" pct={five} />
        <Row label="7d" pct={seven} />
      </button>
      {res && <a href="#/machine" className="oc-usage" style={{ textDecoration: 'none', marginTop: 2 }} title="Memory: open Machine"><Row label="Mem" pct={res.memUsedPct} warnAt={80} redAt={90} /></a>}
    </div>
  );
}
