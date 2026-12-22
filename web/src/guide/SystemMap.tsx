// Live system map: UI ↔ server ↔ claude runs ↔ KwikScout/Slack/Jira/DBs/tmux. Each node carries a live badge.
import type { Live, MapNode } from './data.ts';

export type Badge = { text: string; tone: 'ok' | 'warn' | 'danger' | 'muted' | 'accent' };

const pct = (v: number | null | undefined) => (v == null ? '—' : `${Math.round(v * 100)}%`);

/** The live badge for a map node, from /api/guide/live. Unknown keys and absent workstreams are "muted". */
export function badgeFor(status: string | undefined, live: Live | null): Badge | null {
  if (!status) return null;
  if (!live) return { text: '…', tone: 'muted' };
  const st = live.statuses;
  switch (status) {
    case 'ui': return { text: 'you are here', tone: 'accent' };
    case 'server': return { text: `up ${fmtUptime(live.uptimeSec)}`, tone: 'ok' };
    case 'policy': return live.policy.status === 'ok' ? { text: `policy ok · ${live.policy.toolCount} tools`, tone: 'ok' }
      : live.policy.status === 'failed' ? { text: 'policy failed', tone: 'danger' } : { text: `policy ${live.policy.status}`, tone: 'warn' };
    case 'watcher': return live.watcher.ticking ? { text: 'checking now', tone: 'accent' } : live.watcher.on ? { text: 'on', tone: 'ok' } : live.watcher.banner ? { text: 'paused', tone: 'warn' } : { text: 'off', tone: 'muted' };
    case 'investigator': return live.investigating?.length ? { text: `${live.investigating.length} investigating`, tone: 'accent' } : { text: 'idle', tone: 'muted' };
    case 'executor': return live.executorLive ? { text: 'LIVE', tone: 'danger' } : { text: 'dry run', tone: 'ok' };
    case 'runs': return { text: `${live.runs.live} running · 5h ${pct(live.usage.fiveHour)}`, tone: (live.usage.fiveHour ?? 0) >= 0.7 ? 'warn' : live.runs.live ? 'accent' : 'muted' };
    case 'kwikscout': return live.connectors ? { text: `${live.connectors.kwikscout} tools`, tone: live.connectors.kwikscout ? 'ok' : 'danger' } : { text: 'no tool check yet', tone: 'muted' };
    case 'slack': return live.connectors ? { text: `${live.connectors.slack} reads`, tone: live.connectors.slack ? 'ok' : 'danger' } : { text: 'no tool check yet', tone: 'muted' };
    case 'jira': return live.connectors ? { text: `${live.connectors.atlassian} reads`, tone: live.connectors.atlassian ? 'ok' : 'danger' } : { text: 'no tool check yet', tone: 'muted' };
    case 'store': return { text: 'SQLite · WAL', tone: 'ok' };
    default: {
      const s = st[status];
      if (!s) return { text: 'not in this build', tone: 'muted' };
      return { text: s.detail, tone: s.ok === false ? 'danger' : s.ok ? 'ok' : 'muted' };
    }
  }
}

export function fmtUptime(sec: number): string {
  if (sec < 90) return `${sec}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  if (sec < 172800) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86400)}d`;
}

const TONE: Record<Badge['tone'], string> = { ok: '#5BD49A', warn: '#F0B35A', danger: '#F26B6B', muted: '#6E6E78', accent: '#8E95FF' };
const NW = 156;
const NH = 52;

export function SystemMap({ nodes, edges, live, selected, onSelect }: { nodes: MapNode[]; edges: [string, string, string?][]; live: Live | null; selected: string | null; onSelect: (id: string) => void }) {
  const pos = new Map(nodes.map((n) => [n.id, n]));
  const W = Math.max(...nodes.map((n) => n.x)) + NW / 2 + 24;
  const H = Math.max(...nodes.map((n) => n.y)) + NH / 2 + 24;
  // Clip a center-to-center line to the node boxes.
  const clip = (a: MapNode, b: MapNode) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = (n: number, d: number) => (d === 0 ? Infinity : n / Math.abs(d));
    const ta = Math.min(t(NW / 2 + 4, dx), t(NH / 2 + 4, dy));
    return { x1: a.x + dx * Math.min(ta, 0.5), y1: a.y + dy * Math.min(ta, 0.5), x2: b.x - dx * Math.min(ta, 0.5), y2: b.y - dy * Math.min(ta, 0.5) };
  };
  return (
    <div style={{ overflowX: 'auto', borderRadius: 12, border: '1px solid var(--line)', background: 'radial-gradient(700px 260px at 40% 0%, rgba(142,149,255,.07), transparent 70%), linear-gradient(180deg,#0B0B0E,#08080A)' }}>
      <svg width="100%" viewBox={`0 0 ${W} ${H}`} style={{ minWidth: 720, display: 'block' }} role="group" aria-label="System map">
        <defs>
          <marker id="map-ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#4A4A55" /></marker>
          <marker id="map-ah-sel" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#8E95FF" /></marker>
        </defs>
        {edges.map(([a, b, label]) => {
          const na = pos.get(a), nb = pos.get(b);
          if (!na || !nb) return null;
          const c = clip(na, nb);
          const on = selected === a || selected === b;
          return (
            <g key={`${a}-${b}`}>
              <line {...c} stroke={on ? '#8E95FF' : '#2E2E37'} strokeWidth={on ? 1.6 : 1.2} markerEnd={`url(#${on ? 'map-ah-sel' : 'map-ah'})`} />
              {label && <text x={(c.x1 + c.x2) / 2} y={(c.y1 + c.y2) / 2 - 5} textAnchor="middle" fontSize="10.5" fill={on ? '#AEB3FF' : '#5E5E68'}>{label}</text>}
            </g>
          );
        })}
        {nodes.map((n) => {
          const b = badgeFor(n.status, live);
          const sel = selected === n.id;
          return (
            <g key={n.id} className={`g-node${sel ? ' sel' : ''}`} tabIndex={0} role="button" aria-pressed={sel} aria-label={`${n.label}${b ? `: ${b.text}` : ''}`}
              onClick={() => onSelect(n.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(n.id); } }}>
              <rect className="box" x={n.x - NW / 2} y={n.y - NH / 2} width={NW} height={NH} rx={11} fill={sel ? '#1A1A24' : '#121217'} stroke="#2B2B33" />
              <text x={n.x - NW / 2 + 12} y={n.y - 6} fontSize="12.5" fontWeight="600" fill="#ECECF0">{n.label}</text>
              {b ? (
                <>
                  <circle cx={n.x - NW / 2 + 15} cy={n.y + 11} r={3.5} fill={TONE[b.tone]}>
                    {b.tone === 'accent' && <animate attributeName="opacity" values="1;.3;1" dur="1.4s" repeatCount="indefinite" />}
                  </circle>
                  <text x={n.x - NW / 2 + 24} y={n.y + 15} fontSize="10.5" fill={TONE[b.tone] === '#6E6E78' ? '#7C7C86' : TONE[b.tone]}>{b.text.length > 24 ? `${b.text.slice(0, 23)}…` : b.text}</text>
                </>
              ) : <text x={n.x - NW / 2 + 12} y={n.y + 14} fontSize="10.5" fill="#7C7C86">{n.sub}</text>}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
