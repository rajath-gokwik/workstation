// Top bar: only at red memory pressure, a dot and "Memory red" that opens Machine (yellow is this Mac's usual state, 21 Dec).
// The numbers (5h, 7d, Mem) live once, in the sidebar footer (PM proposal #31).
import { useEffect, useState } from 'react';
import { api } from '../api.ts';

type Level = 'green' | 'yellow' | 'red';
interface Mini { sample: { level: Level } | null; flags: { key: string; text: string }[] }

const COLOR: Record<Level, string> = { green: 'var(--ok)', yellow: 'var(--warn)', red: 'var(--danger)' };

export function MachineChip() {
  const [m, setM] = useState<Mini | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => { if (document.visibilityState === 'visible') api<Mini>('GET', '/api/machine').then((v) => { if (alive) setM(v); }, () => {}); };
    load();
    const t = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  const level = m?.sample?.level;
  if (!m || level !== 'red') return null;
  return (
    <a href="#/machine" className="oc-machine-chip" title={m.flags.map((f) => f.text).join('\n') || 'Open Machine'}>
      <span className="dot" style={{ background: COLOR[level] }} />
      <span style={{ color: COLOR[level] }}>Memory {level}</span>
    </a>
  );
}
