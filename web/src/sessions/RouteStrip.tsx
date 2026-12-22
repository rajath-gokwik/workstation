// The team's way to prod, inline in the session's status row: one small dot per station (filled = reached, ring = the
// work is here, amber = waiting for you), ✓ where the session reported it tested. Details live in each station's tooltip.
// Stations come from the team plugin (workstation.json `route`); each PR's place from the server (`spot`).
import type { Gate, PrView, Stage } from './SessionView.tsx';

export interface RouteStation { name: string; sub?: string; branch?: string; comment?: string; trap?: string; skill?: string; blockers?: { text: string; link?: string }[] }

const prLabel = (url: string) => url.replace(/^https:\/\/github\.com\/[^/]+\//, '').replace('/pull/', '#');

export function RouteStrip({ route, prs, stages, gate, openShots }: { route: RouteStation[]; prs: PrView[]; stages: Record<string, Stage>; gate: Gate | null; openShots: (stage: string) => void }) {
  // Only this work's own and release PRs move it: someone else's PR it helped with never holds it back (HUFT, 21 Dec).
  const mine = prs.filter((p) => p.role !== 'others');
  const placed = mine.filter((p) => p.spot && p.state !== 'CLOSED');
  const reported = route.map((s, i) => (stages[s.name] ? i : -1)).filter((i) => i >= 0);
  if (route.length < 2 || (!placed.length && !reported.length)) return null;
  const open = placed.filter((p) => p.state === 'OPEN');
  // Where the work is: the least advanced open PR, else the furthest any PR got (or the session reported).
  const now = open.length ? Math.min(...open.map((p) => p.spot!.station)) : Math.max(...placed.map((p) => p.spot!.station), ...reported);
  // A gate waits at the next station when it is that station's deploy comment; any other gate waits where the work is.
  const cmd = String((gate?.input as { command?: unknown } | null)?.command ?? '');
  const next = route[now + 1];
  const waitAt = !gate || gate.decision === 'question' ? null : next?.comment && new RegExp(next.comment.replace(/^\^/, '')).test(cmd) ? now + 1 : now;
  return (
    <span className="ses-route" aria-label="Where this work is on the way to prod">
      {route.map((s, i) => {
        const here = placed.filter((p) => p.spot!.station === i);
        const st = stages[s.name];
        // The last station with nothing left open is finished, not "here": filled like the ones before it.
        const cls = i === waitAt ? 'wait' : i === now && !(i === route.length - 1 && !open.length) ? 'now' : i <= now ? 'done' : '';
        const tip = [s.sub, ...here.map((p) => `${prLabel(p.url)}: ${p.spot!.note ?? ''}`), st?.tested && `Tested${st.note ? `: ${st.note}` : ''}`,
          st?.screenshots.length && `${st.screenshots.length} screenshot(s): click to open`, s.trap && `Watch out: ${s.trap}`].filter(Boolean).join('\n');
        const shots = !!st?.screenshots.length;
        return (
          <span key={s.name} className="ses-route-step">
            {i > 0 && <span className={`ses-route-line${i <= now ? ' done' : ''}`} />}
            <span className={`ses-route-stop ${cls}`} title={tip} role={shots ? 'button' : undefined} tabIndex={shots ? 0 : undefined}
              onClick={shots ? () => openShots(s.name) : undefined} onKeyDown={shots ? (e) => { if (e.key === 'Enter') openShots(s.name); } : undefined}>
              <span className="dot" /><span className="name">{s.name}</span>{st?.tested && <span className="ok">✓</span>}
            </span>
          </span>
        );
      })}
    </span>
  );
}
