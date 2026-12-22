// Sidebar › Update: shows only when main on GitHub has something new for the app or the team plugin. With nothing of
// yours in the way it fast-forwards and restarts; otherwise the Maintainer merges it (UPDATE.md) and its card on the
// Maintainer page waits for Accept.
import { useState } from 'react';
import { api } from '../api.ts';
import { toast } from '../terminals/toast.ts';
import type { UpdateCard, UpdateState } from '../types.ts';
import { go } from '../ui.tsx';

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Waits for the old server to stop and the new one to answer, then loads the new page. */
async function reloadWhenBack(): Promise<boolean> {
  let down = false;
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const up = await fetch('/api/health', { headers: { authorization: `Bearer ${window.__ONCALL_TOKEN__ ?? ''}` } }).then((r) => r.ok, () => false);
    if (!up) down = true;
    else if (down) { location.reload(); return true; }
  }
  return false;
}

export function UpdateButton({ update }: { update: UpdateState | undefined }) {
  const [busy, setBusy] = useState(false);
  if (!update) return null;
  const { app, team } = update;
  if (update.merging || update.card) {
    return (
      <button type="button" className="oc-update" onClick={() => go('/dev')} title="The Maintainer is bringing main's new features in next to yours">
        <span className="oc-update-dot" />{update.card?.ready ? 'Update ready' : 'Update merging…'}
      </button>
    );
  }
  if (!app.behind && !team.behind) return null;
  const what = [app.behind && plural(app.behind, 'app change'), team.behind && plural(team.behind, 'skill change')].filter(Boolean).join(' · ');
  const run = async () => {
    setBusy(true);
    try {
      const r = await api<{ how: 'pull' | 'maintainer' }>('POST', '/api/update');
      if (r.how === 'maintainer') { setBusy(false); toast('The Maintainer is merging main with your changes'); go('/dev'); return; }
    } catch (e) { setBusy(false); toast((e as Error).message, 'danger'); return; }
    toast('Updating: Workstation restarts in a minute or two');
    if (!(await reloadWhenBack())) { setBusy(false); toast('The update did not finish: see data/update.log', 'danger'); }
  };
  return (
    <button type="button" className="oc-update" onClick={() => void run()} disabled={busy} title={`New on main: ${what}. Waits for running Claude work first.`}>
      <span className="oc-update-dot" />{busy ? 'Updating…' : 'Update'}<span className="oc-update-n">{app.behind + team.behind} new</span>
    </button>
  );
}

const OUTCOME_TONE: Record<UpdateCard['yours'][number]['outcome'], string> = { kept: '#5BD49A', adapted: '#9DC2FF', 'covered by main': 'var(--t3)', dropped: '#F0B35A' };

/** Maintainer page: what the update brings, what happened to your changes, the calls left to you, Accept / Discard. */
export function UpdateCardView({ update }: { update: UpdateState | undefined }) {
  const [busy, setBusy] = useState(false);
  const c = update?.card;
  if (!update?.merging && !c) return null;
  const open = c?.choices.filter((x) => x.answer == null).length ?? 0;
  const act = async (what: 'accept' | 'discard') => {
    setBusy(true);
    try { await api('POST', `/api/update/${what}`); } catch (e) { setBusy(false); toast((e as Error).message, 'danger'); return; }
    if (what === 'discard') { setBusy(false); toast('Update discarded: nothing changed'); return; }
    toast('Accepted: Workstation rebuilds and restarts');
    if (!(await reloadWhenBack())) { setBusy(false); toast('The update did not finish: see data/update.log', 'danger'); }
  };
  return (
    <section aria-label="Update" className="oc-upcard">
      <div className="oc-upcard-head">
        <span style={{ fontWeight: 500 }}>Update from main</span>
        <span style={{ color: 'var(--t3)' }}>{!c ? 'merging in a separate copy…' : c.ready ? c.checks : open ? `${plural(open, 'choice')} for you in the terminal below` : 'checking…'}</span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button className="btn btn-primary" style={{ height: 26, fontSize: 12 }} disabled={busy || !c?.ready} onClick={() => void act('accept')}>Accept</button>
          <button className="btn" style={{ height: 26, fontSize: 12 }} disabled={busy} onClick={() => void act('discard')}>Discard</button>
        </span>
      </div>
      {c && (
        <div className="oc-upcard-cols">
          <div><div className="label">New on main</div>{c.new.map((n) => <div key={n} className="oc-upcard-li">{n}</div>)}</div>
          <div><div className="label">Your changes</div>{c.yours.map((y) => (
            <div key={y.what} className="oc-upcard-li"><span style={{ color: OUTCOME_TONE[y.outcome] }}>{y.outcome}</span> · {y.what}{y.note ? <span style={{ color: 'var(--t3)' }}> · {y.note}</span> : null}</div>
          ))}</div>
          {c.choices.length > 0 && <div><div className="label">Your calls</div>{c.choices.map((x) => (
            <div key={x.question} className="oc-upcard-li">{x.question} <span style={{ color: x.answer ? '#5BD49A' : '#F0B35A' }}>{x.answer ?? 'waiting for you'}</span></div>
          ))}</div>}
        </div>
      )}
    </section>
  );
}
