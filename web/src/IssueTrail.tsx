// Issue page: how the session got to its answer, as a trail of stops (ticket, data, logs, code, browser, KwikScout,
// Slack, reply). A stop where Claude said what it found is a milestone; click any stop for what it looked at.
import { useEffect, useState } from 'react';
import { api } from './api.ts';

type Kind = 'ticket' | 'data' | 'logs' | 'code' | 'browser' | 'kwikscout' | 'slack' | 'reply';
interface Stop { kind: Kind; calls: number; errors: number; looked: string[]; found: string | null; at: string | null }

const KIND: Record<Kind, { label: string; color: string }> = {
  ticket: { label: 'Ticket', color: '#8E95FF' }, data: { label: 'Data', color: '#5BD49A' }, logs: { label: 'Logs', color: '#F0B35A' },
  code: { label: 'Code', color: '#6EC1F5' }, browser: { label: 'Browser', color: '#D98EF2' }, kwikscout: { label: 'KwikScout', color: '#C4C4CC' },
  slack: { label: 'Slack', color: '#F28E8E' }, reply: { label: 'Reply', color: '#E4E4EA' },
};

export function IssueTrail({ id, version }: { id: number; version: number }) {
  const [stops, setStops] = useState<Stop[] | null>(null);
  const [sel, setSel] = useState<number | null>(null);
  useEffect(() => { api<{ stops: Stop[] }>('GET', `/api/issues/${id}/trail`).then((r) => setStops(r.stops), () => setStops([])); }, [id, version]);
  if (!stops?.length) return null;
  const totals = Object.entries(stops.reduce<Record<string, number>>((m, s) => ({ ...m, [s.kind]: (m[s.kind] ?? 0) + s.calls }), {})).sort((a, b) => b[1] - a[1]);
  const s = sel != null ? stops[sel] : null;
  return (
    <section className="trail">
      <div className="trail-head">
        <span>How it was found</span>
        <span className="trail-sum">{totals.map(([k, n]) => <span key={k}><i style={{ background: KIND[k as Kind].color }} />{KIND[k as Kind].label} {n}</span>)}</span>
      </div>
      <div className="trail-path" role="list">
        {stops.map((x, i) => (
          <button key={i} role="listitem" className={`trail-stop${x.found ? ' found' : ''}${sel === i ? ' sel' : ''}`} onClick={() => setSel(sel === i ? null : i)}
            title={`${KIND[x.kind].label}: ${x.looked[0] ?? ''}`} style={{ ['--c' as string]: KIND[x.kind].color, animationDelay: `${Math.min(i, 30) * 25}ms` }}>
            <span className="dot" />{x.found || x.kind === 'reply' ? <span className="lbl">{KIND[x.kind].label}{x.calls > 1 ? ` ×${x.calls}` : ''}</span> : null}
            {x.errors > 0 && <span className="err" />}
          </button>
        ))}
      </div>
      {s && (
        <div className="trail-detail">
          <div><b style={{ color: KIND[s.kind].color }}>{KIND[s.kind].label}</b> · {s.calls} call{s.calls === 1 ? '' : 's'}{s.errors ? `, ${s.errors} failed` : ''}</div>
          {s.looked.map((l) => <code key={l}>{l}</code>)}
          {s.found && <div className="trail-found">{s.found}</div>}
        </div>
      )}
    </section>
  );
}
