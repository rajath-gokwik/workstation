// Reusable sequence diagram (lanes + steps) with a step inspector, prev/next and keyboard navigation.
import { useEffect, useRef, useState } from 'react';
import { Md } from '../render/render.tsx';
import type { Flow, Lane } from './data.ts';

const ROW = 40;
/** A review's flow diff marks steps the PR adds, changes or removes. */
const CHANGE = { added: '#5BD49A', changed: '#F0B35A', removed: '#F26B6B' } as const;
const SEC = 30;
const TOP = 56;

function laneColor(lanes: Record<string, Lane>, id: string) { return lanes[id]?.color ?? '#8C8C96'; }

export function SequenceDiagram({ flow, lanes, selected, onSelect }: { flow: Flow; lanes: Record<string, Lane>; selected: number; onSelect: (i: number) => void }) {
  const L = flow.lanes;
  const padL = 96;
  const padR = 76;
  // Columns fit the container (between 112 and 190 px), so most flows need no sideways scroll.
  const wrap = useRef<HTMLDivElement>(null);
  const [avail, setAvail] = useState(900);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setAvail(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const colW = Math.max(112, Math.min(190, Math.floor((avail - padL - padR - 4) / Math.max(1, L.length - 1))));
  const boxW = Math.min(124, colW - 8);
  const W = padL + padR + colW * (L.length - 1);
  const X = (k: string) => padL + colW * L.indexOf(k);
  let y = TOP + 12;
  const rows: { y: number; i: number | null; section?: string }[] = [];
  flow.steps.forEach((s, i) => {
    if (s.section) { rows.push({ y, i: null, section: s.section }); y += SEC; }
    rows.push({ y, i });
    y += ROW;
  });
  const H = y + 14;
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    ref.current?.querySelector<SVGGElement>(`g.st[data-i="${selected}"]`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selected]);
  const fit = (t: string, px: number) => { const max = Math.max(8, Math.floor(px / 6.6)); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

  return (
    <div ref={wrap} style={{ overflowX: 'auto', borderRadius: 10, border: '1px solid var(--line)', background: 'linear-gradient(180deg,#0B0B0E,#08080A)' }}>
      <svg ref={ref} className="g-seq" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="group" aria-label={`Sequence diagram: ${flow.name}`}>
        <defs>
          {L.map((k) => (
            <marker key={k} id={`ah-${flow.id}-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill={laneColor(lanes, k)} />
            </marker>
          ))}
        </defs>
        {L.map((k) => {
          const x = X(k);
          const c = laneColor(lanes, k);
          return (
            <g key={k}>
              <line x1={x} y1={TOP} x2={x} y2={H - 6} stroke="#23232B" strokeWidth="1.5" strokeDasharray="2 4" />
              <rect x={x - boxW / 2} y={12} width={boxW} height={30} rx={8} fill="#111116" stroke={c} strokeOpacity=".55" />
              <circle cx={x - boxW / 2 + 13} cy={27} r={3.5} fill={c} />
              <text x={x + 5} y={31.5} textAnchor="middle" fontSize="12" fontWeight="600" fill="#E6E6EA">{fit(lanes[k]?.name ?? k, boxW - 30)}</text>
            </g>
          );
        })}
        {rows.map((r) => {
          if (r.i == null) return <text key={`s${r.y}`} x={14} y={r.y + 19} fontSize="10.5" fontWeight="600" letterSpacing=".08em" fill="#6E6E78">{r.section!.toUpperCase()}</text>;
          const i = r.i;
          const s = flow.steps[i];
          const x1 = X(s.from);
          const x2 = X(s.to);
          const my = r.y + 26;
          const c = s.change ? CHANGE[s.change] : laneColor(lanes, s.from);
          const dash = s.dashed || s.change === 'removed' ? '5 4' : undefined;
          const sel = i === selected;
          return (
            <g key={i} className={`st${sel ? ' sel' : ''}`} data-i={i} tabIndex={-1} role="button" aria-pressed={sel} aria-label={`Step ${i + 1}: ${s.label}`} onClick={() => onSelect(i)}>
              <rect className="hit" x={4} y={r.y + 2} width={W - 8} height={ROW - 4} rx={7} fill={s.change ? `${CHANGE[s.change]}14` : 'transparent'} />
              <circle cx={22} cy={my - 4} r={10} fill={sel ? '#8E95FF' : '#17171D'} stroke={sel ? '#8E95FF' : '#2B2B33'} />
              <text x={22} y={my} textAnchor="middle" fontSize="10.5" fontWeight="600" fill={sel ? '#0B0B12' : '#9A9AA4'}>{i + 1}</text>
              {s.failure?.length ? <circle cx={38} cy={my - 12} r={2.5} fill="#F26B6B" /> : null}
              {x1 === x2 ? (
                <>
                  <path d={`M${x1},${my - 8} h32 v14 h-28`} fill="none" stroke={c} strokeWidth="1.6" strokeDasharray={dash} markerEnd={`url(#ah-${flow.id}-${s.from})`} />
                  <text className="lbl" x={x1 + 40} y={my + 2} fontSize="12" fill="#C4C4CC">{fit(s.label, Math.max(colW * 1.5, W - x1 - 60))}</text>
                </>
              ) : (
                <>
                  <line x1={x1} y1={my} x2={x2 - Math.sign(x2 - x1) * 3} y2={my} stroke={c} strokeWidth="1.6" strokeDasharray={dash} markerEnd={`url(#ah-${flow.id}-${s.from})`} />
                  <text className="lbl" x={(x1 + x2) / 2} y={my - 7} textAnchor="middle" fontSize="12" fill="#C4C4CC">{fit(s.label, Math.abs(x2 - x1) + 40)}</text>
                </>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function StepInspector({ flow, lanes, i, onSelect, onFile }: { flow: Flow; lanes: Record<string, Lane>; i: number; onSelect: (i: number) => void; onFile: (path: string) => void }) {
  const s = flow.steps[i];
  if (!s) return null;
  const chip = (k: string) => (
    <span className="g-chip" style={{ background: 'transparent', boxShadow: 'inset 0 0 0 1px var(--line-strong)', color: 'var(--t1)' }}>
      <span className="dot" style={{ background: laneColor(lanes, k) }} />{lanes[k]?.name ?? k}
    </span>
  );
  return (
    <aside className="card" aria-label="Step details" style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12, position: 'sticky', top: 72, maxHeight: 'calc(100vh - 96px)', overflow: 'auto' }}>
      <div className="g-eyebrow">Step {i + 1} of {flow.steps.length}</div>
      <h3 className="g-h2" style={{ fontSize: 17 }}>{s.label}</h3>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12, color: 'var(--t3)' }}>
        {chip(s.from)}{s.from !== s.to && <><span>→</span>{chip(s.to)}</>}
        {s.dashed && <span style={{ marginLeft: 4 }}>reply</span>}
      </div>
      <Md text={s.what} className="small" />
      {s.policy && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="label">Policy / prompt excerpt</span>
          <pre className="g-policy">{s.policy}</pre>
        </div>
      )}
      {s.files?.length ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="label">Code</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {s.files.map((f) => <button key={f} className="g-file" onClick={() => onFile(f)} title="Show the source">{f}</button>)}
          </div>
        </div>
      ) : null}
      {s.failure?.length ? (
        <div className="g-fail">
          <div className="label" style={{ color: '#F59A9A', marginBottom: 4 }}>What can go wrong</div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: '20px', display: 'flex', flexDirection: 'column', gap: 4 }}>
            {s.failure.map((f, k) => <li key={k}><Md text={f} className="small" /></li>)}
          </ul>
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
        <button className="btn" style={{ flex: 1, justifyContent: 'center' }} disabled={i === 0} onClick={() => onSelect(i - 1)}>← Previous</button>
        <button className="btn" style={{ flex: 1, justifyContent: 'center' }} disabled={i === flow.steps.length - 1} onClick={() => onSelect(i + 1)}>Next →</button>
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--t3)', textAlign: 'center' }}><span className="kbd">←</span> <span className="kbd">→</span> or <span className="kbd">J</span> <span className="kbd">K</span> to step</div>
    </aside>
  );
}
