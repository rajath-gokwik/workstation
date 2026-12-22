import type { CSSProperties } from 'react';
import { Md } from './render/render.tsx';
import type { IssueSummary, Message, Source, State } from './types.ts';
import { isExecuting } from './display.ts';

export const go = (path: string) => { location.hash = path; };

// ---- time ----
export function age(iso: string | null): string {
  if (!iso) return '';
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}
export const hhmm = (iso: string | number | null) => {
  if (iso == null) return '';
  const d = typeof iso === 'number' ? new Date(iso * 1000) : new Date(iso);
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
};
export function resetsLabel(sec: number | null): string {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const hours = (d.getTime() - Date.now()) / 3_600_000;
  if (hours < 20) return `Resets ${hhmm(sec)}`;
  if (hours < 24 * 6) return `Resets ${d.toLocaleDateString('en-GB', { weekday: 'short' })}`;
  return `Resets ${d.toLocaleDateString('en-GB', { month: 'short', day: 'numeric' })}`;
}

export const SOURCE_LABEL: Record<Source, string> = { jira: 'Jira', health: 'Health', fire: 'FIRE', github: 'GitHub' };
/** Where an issue lives, for "Open in …" labels. */
export const SOURCE_HOME: Record<Source, string> = { jira: 'Jira', health: 'Slack', fire: 'Slack', github: 'GitHub' };

// ---- chips ----
const TONE = {
  warn: ['rgba(240,179,90,.12)', '#F0B35A'], accent: ['rgba(142,149,255,.12)', '#AEB3FF'], grey: ['rgba(180,180,188,.08)', '#B4B4BC'],
  ok: ['rgba(91,212,154,.10)', '#5BD49A'], danger: ['rgba(242,107,107,.12)', '#F59A9A'],
} as const;

export function chipFor(i: Pick<IssueSummary, 'state' | 'has_draft' | 'state_note'> & { session?: IssueSummary['session'] }): { label: string; tone: keyof typeof TONE } {
  // The session's own state wins while it is waiting on Rajath (a keypress, or a question at the end of a turn).
  if (i.session?.status === 'asking') return { label: 'Waiting for your OK', tone: 'warn' };
  if (i.state === 'investigating' && (i.session?.status === 'idle' || i.session?.status === 'stopped')) return { label: 'Waiting for you', tone: 'warn' };
  const map: Record<State, [string, keyof typeof TONE]> = {
    new: ['Queued', 'accent'], investigating: ['Investigating', 'accent'], ready: [i.has_draft ? 'Draft ready' : 'Needs you', 'warn'],
    waiting: ['Waiting', 'grey'], not_ours: ['Not ours', 'grey'], joined: ['In incident', 'grey'], failed: ['Failed', 'danger'],
    // A live approval stays `approved` until its last step and the read-back finish: it's running, not done.
    approved: isExecuting(i.state, i.state_note) ? ['Executing…', 'accent'] : ['Approved (dry run)', 'ok'], partial: ['Partly done', 'warn'], needs_reconciliation: ['Check by hand', 'danger'], done: ['Done', 'ok'],
  };
  const [label, tone] = map[i.state];
  return { label, tone };
}

export function Chip({ label, tone }: { label: string; tone: keyof typeof TONE }) {
  const style: CSSProperties = { alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', height: 22, padding: '0 9px', borderRadius: 999, fontSize: 12, fontWeight: 500, background: TONE[tone][0], color: TONE[tone][1], whiteSpace: 'nowrap' };
  return <span style={style}>{label}</span>;
}

// ---- conversation ----
function Avatar({ who }: { who: Message['role'] }) {
  const you = who === 'user';
  const style: CSSProperties = {
    width: 26, height: 26, borderRadius: '50%', flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 600,
    ...(you ? { background: 'var(--selected)', color: 'var(--t2)', boxShadow: 'inset 0 0 0 1px var(--line-strong)' }
      : who === 'system' ? { background: 'var(--surface-2)', color: 'var(--t3)', boxShadow: 'inset 0 0 0 1px var(--line-strong)' }
      : { background: 'linear-gradient(140deg,#B9BDFF,#7C82F2)', color: '#0B0B12' }),
  };
  return <span style={style}>{you ? 'R' : who === 'system' ? '·' : 'C'}</span>;
}

export function MessageView({ role, text, time }: { role: Message['role']; text: string; time: string }) {
  return (
    <div style={{ display: 'flex', gap: 12 }}>
      <Avatar who={role} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <span style={{ fontSize: 13, lineHeight: '20px' }}>
          <span style={{ fontWeight: 500 }}>{role === 'user' ? 'You' : role === 'system' ? 'Console' : 'Claude'}</span>{' '}
          <span style={{ color: 'var(--t3)', fontSize: 12 }}>{time}</span>
        </span>
        {role === 'assistant'
          ? <Md text={text} /> /* Claude replies are markdown: same renderer and type as the Chats page */
          : <div className="msg-text" style={{ fontSize: role === 'system' ? 13 : 15, lineHeight: role === 'system' ? '21px' : '25px', color: role === 'system' ? 'var(--t2)' : 'var(--prose)' }}>{text}</div>}
      </div>
    </div>
  );
}

// ---- chart (same path builder as the mockup) ----
export function Chart({ chart }: { chart: { title: string; sub?: string; status?: string; threshold?: number | null; series: { t: string; v: number }[] } }) {
  const W = 640, H = 140, pad = 8;
  const vals = chart.series.map((p) => p.v);
  const max = Math.max(...vals, chart.threshold ?? 0) * 1.05 || 1;
  const x = (i: number) => (i / (vals.length - 1)) * W;
  const y = (v: number) => H - pad - (v / max) * (H - pad * 2);
  const pts = vals.map((v, i) => [x(i), y(v)]);
  const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  const area = `${line} L${W} ${H} L0 ${H} Z`;
  const last = pts[pts.length - 1];
  const tickIdx = [...new Set([0, Math.round((vals.length - 1) / 3), Math.round((2 * (vals.length - 1)) / 3), vals.length - 1])];
  const recovered = /recover|normal/i.test(chart.status ?? '');
  return (
    <figure className="card" style={{ margin: 0, padding: '16px 18px 12px' }}>
      <figcaption style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>{chart.title}</span>
        {chart.sub && <span style={{ fontSize: 12, color: 'var(--t3)' }}>{chart.sub}</span>}
        {chart.status && <span style={{ marginLeft: 'auto', fontSize: 12, fontWeight: 500, color: recovered ? '#5BD49A' : '#F0B35A' }}>{chart.status}</span>}
      </figcaption>
      <svg role="img" aria-label={`${chart.title}: ${chart.series.map((p) => `${p.t} ${p.v}`).join(', ')}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ width: '100%', height: 140, display: 'block' }}>
        <defs>
          <linearGradient id="fillg" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#8E95FF" stopOpacity=".28" />
            <stop offset="1" stopColor="#8E95FF" stopOpacity="0" />
          </linearGradient>
        </defs>
        {chart.threshold != null && <line x1="0" y1={y(chart.threshold)} x2={W} y2={y(chart.threshold)} stroke="#F0B35A" strokeOpacity=".55" strokeDasharray="4 5" strokeWidth="1" />}
        <path d={area} fill="url(#fillg)" />
        <path d={line} fill="none" stroke="#8E95FF" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={last[0]} cy={last[1]} r="3.5" fill={recovered ? '#5BD49A' : '#8E95FF'} />
        <circle cx={last[0]} cy={last[1]} r="8" fill={recovered ? '#5BD49A' : '#8E95FF'} fillOpacity=".18" />
      </svg>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 11, lineHeight: '16px', color: 'var(--t3)' }}>
        {tickIdx.map((i) => <span key={i}>{chart.series[i].t}</span>)}
      </div>
    </figure>
  );
}
