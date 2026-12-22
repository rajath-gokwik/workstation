import { useMemo } from 'react';
import type { StateGraph, StateMeta } from './data.ts';
import { layered } from './layout.ts';

export const GROUP_COLOR: Record<string, string> = { 'Needs you': '#F0B35A', Investigating: '#8E95FF', Waiting: '#8C8C96', Done: '#5BD49A', 'Not ours': '#6E6E78', Working: '#8E95FF' };

const NW = 132;
const NH = 40;

export function StateDiagram({ graph, meta, selected, onSelect }: { graph: StateGraph; meta: Record<string, StateMeta>; selected: string | null; onSelect: (s: string) => void }) {
  const L = useMemo(() => layered(graph.states, graph.transitions), [graph]);
  const pos = new Map(L.nodes.map((n) => [n.id, n]));
  const W = L.width + 40;
  const H = L.height + 70;
  const edgePath = (from: string, to: string, back: boolean, k: number) => {
    const a = pos.get(from)!;
    const b = pos.get(to)!;
    if (!back) {
      const x1 = a.x + NW / 2, y1 = a.y, x2 = b.x - NW / 2 - 4, y2 = b.y;
      const dx = Math.max(30, (x2 - x1) / 2);
      return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
    }
    // Back edges arc under (or over, alternating) the nodes.
    const below = k % 2 === 0;
    const x1 = a.x, y1 = a.y + (below ? NH / 2 : -NH / 2), x2 = b.x + 8, y2 = b.y + (below ? NH / 2 + 4 : -NH / 2 - 4);
    const lift = 34 + Math.abs(a.rank - b.rank) * 10;
    const cy = below ? Math.max(y1, y2) + lift : Math.min(y1, y2) - lift;
    return `M${x1},${y1} C${x1},${cy} ${x2},${cy} ${x2},${y2}`;
  };
  return (
    <div style={{ overflowX: 'auto', borderRadius: 10, border: '1px solid var(--line)', background: 'linear-gradient(180deg,#0B0B0E,#08080A)' }}>
      <svg width="100%" viewBox={`0 -20 ${W} ${H}`} style={{ display: 'block', minWidth: 640 }} role="group" aria-label="Issue state machine">
        <defs>
          {['dim', 'in', 'out', 'base'].map((k) => (
            <marker key={k} id={`sm-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill={k === 'in' ? '#8E95FF' : k === 'out' ? '#5BD49A' : k === 'dim' ? '#2B2B33' : '#55555F'} />
            </marker>
          ))}
        </defs>
        {L.edges.map((e, k) => {
          const isOut = selected === e.from;
          const isIn = selected === e.to;
          const kind = !selected ? 'base' : isOut ? 'out' : isIn ? 'in' : 'dim';
          const color = { base: '#3A3A44', out: '#5BD49A', in: '#8E95FF', dim: '#1E1E24' }[kind];
          return <path key={`${e.from}>${e.to}`} d={edgePath(e.from, e.to, e.back, k)} fill="none" stroke={color} strokeWidth={kind === 'out' || kind === 'in' ? 1.8 : 1.2} strokeDasharray={e.back ? '4 4' : undefined} markerEnd={`url(#sm-${kind})`} />;
        })}
        {L.nodes.map((n) => {
          const m = meta[n.id];
          const color = GROUP_COLOR[m?.group ?? ''] ?? '#8C8C96';
          const sel = selected === n.id;
          return (
            <g key={n.id} className={`g-node${sel ? ' sel' : ''}`} tabIndex={0} role="button" aria-pressed={sel} aria-label={`${m?.label ?? n.id} state`}
              onClick={() => onSelect(n.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(n.id); } }}>
              <rect className="box" x={n.x - NW / 2} y={n.y - NH / 2} width={NW} height={NH} rx={10} fill={sel ? '#1A1A24' : '#121217'} stroke="#2B2B33" />
              <circle cx={n.x - NW / 2 + 14} cy={n.y} r={4} fill={color} />
              <text x={n.x - NW / 2 + 26} y={n.y - 2} fontSize="12.5" fontWeight="600" fill="#ECECF0">{m?.label ?? n.id}</text>
              <text x={n.x - NW / 2 + 26} y={n.y + 12} fontSize="10.5" fill="#7C7C86" fontFamily="var(--mono)">{n.id}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
