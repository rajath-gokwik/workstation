// Issue page, an incident: its items drawn as one cluster around it, so duplicates from Slack and Jira read as one
// event. Colour = where the item came from; a filled dot is settled (answered, joined or done). Click a dot to open it.
import type { Member } from './types.ts';
import { go } from './ui.tsx';

const SOURCE: Record<string, { label: string; color: string }> = {
  jira: { label: 'Jira', color: '#8E95FF' }, health: { label: 'Slack health', color: '#F0B35A' }, fire: { label: 'Slack FIRE', color: '#F26B6B' }, github: { label: 'GitHub', color: '#6EC1F5' },
};
const SETTLED = new Set(['done', 'joined', 'not_ours', 'approved']);
const PER_RING = 18;

export function IncidentCluster({ root, members }: { root: { key: string; source: string }; members: Member[] }) {
  const rings = Math.ceil(members.length / PER_RING);
  const R0 = 70, GAP = 30, size = 2 * (R0 + GAP * (rings - 1)) + 40, c = size / 2;
  const dots = members.map((m, i) => {
    const ring = Math.floor(i / PER_RING), onRing = Math.min(PER_RING, members.length - ring * PER_RING);
    const a = ((i % PER_RING) / onRing) * 2 * Math.PI - Math.PI / 2 + ring * 0.2;
    const r = R0 + ring * GAP;
    return { m, x: c + r * Math.cos(a), y: c + r * Math.sin(a), i };
  });
  const counts = Object.entries(members.reduce<Record<string, number>>((o, m) => ({ ...o, [m.source]: (o[m.source] ?? 0) + 1 }), {}));
  return (
    <div className="cluster">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${members.length} items in this incident`}>
        {dots.map((d) => <line key={`l${d.m.id}`} x1={c} y1={c} x2={d.x} y2={d.y} stroke={SOURCE[d.m.source]?.color ?? '#8C8C96'} strokeOpacity=".25" className="cl-line" style={{ animationDelay: `${d.i * 20}ms` }} />)}
        <circle cx={c} cy={c} r={38} fill="#15151B" stroke={SOURCE[root.source]?.color ?? '#8C8C96'} strokeWidth="2" />
        <text x={c} y={c + 4} textAnchor="middle" fontSize="10.5" fontWeight="600" fill="#E6E6EA">{root.key.length > 12 ? `${root.key.slice(0, 11)}…` : root.key}</text>
        {dots.map((d) => {
          const col = SOURCE[d.m.source]?.color ?? '#8C8C96';
          return (
            <g key={d.m.id} className="cl-dot" style={{ animationDelay: `${d.i * 20}ms` }} onClick={() => go(`/issues/${d.m.id}`)} role="link" aria-label={`${d.m.key} ${d.m.title}`}>
              <title>{`${d.m.key} · ${d.m.title} · ${d.m.state}`}</title>
              <circle cx={d.x} cy={d.y} r={7} fill={SETTLED.has(d.m.state) ? col : '#0B0B0E'} stroke={col} strokeWidth="1.6" />
            </g>
          );
        })}
      </svg>
      <div className="cluster-key">
        <b>One event, {members.length + 1} items</b>
        {counts.map(([s, n]) => <span key={s}><i style={{ background: SOURCE[s]?.color ?? '#8C8C96' }} />{SOURCE[s]?.label ?? s} {n}</span>)}
        <span className="cluster-note">filled = settled · click a dot to open it</span>
      </div>
    </div>
  );
}
