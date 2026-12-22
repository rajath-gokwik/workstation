// Maintainer: one queue above its live terminal — feedback reports (yours and automatic) and what its walkthrough found.
// The walkthrough (server/pm.ts: a look-only session that walks every page) is part of the Maintainer: one line here, its
// findings go straight to the Maintainer unless one is a judgement call (Accept / Reject below).
// Fix types a feedback item into the Maintainer.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { fixWithConsoleDev } from '../feedback/FeedbackPage.tsx';
import { noteTitle, useFeedback } from '../feedback/store.ts';
import { SessionPage } from '../sessions/SessionPage.tsx';
import { toast } from '../terminals/toast.ts';
import { UpdateCardView } from '../shell/Update.tsx';
import type { UpdateState } from '../types.ts';
import { age, Chip, go } from '../ui.tsx';

interface Proposal { id: number; created_at: string; title: string; detail: string; evidence: string; impact: number; status: 'open' | 'accepted' | 'rejected'; terminal: number | null }

export function MaintainerPage({ devId, update }: { devId: number; update: UpdateState | undefined }) {
  const { items } = useFeedback();
  const [pm, setPm] = useState<{ proposals: Proposal[]; running: number | null } | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => api<{ proposals: Proposal[]; running: number | null }>('GET', '/api/pm').then(setPm, () => {}), []);
  useEffect(() => {
    void load();
    void api<{ nextInDays: number | null }>('GET', '/api/maintenance').then((m) => setNext(m.nextInDays), () => {});
    const t = setInterval(load, 20_000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try { await fn(); await load(); } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(null); }
  };
  const feedback = (items ?? []).filter((i) => i.status === 'open' || i.status === 'in_progress');
  const proposals = (pm?.proposals ?? []).filter((p) => p.status === 'open');
  const branches = update?.branches ?? [];
  const count = feedback.length + proposals.length + branches.length;
  // The last walkthrough: its findings, and how many went to the Maintainer.
  const lastPass = (pm?.proposals ?? []).reduce((m, p) => Math.max(m, p.terminal ?? 0), 0);
  const found = (pm?.proposals ?? []).filter((p) => (p.terminal ?? 0) === lastPass);
  const lastAt = found.reduce((m, p) => (p.created_at > m ? p.created_at : m), '');

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <UpdateCardView update={update} />
      <section aria-label="Maintainer queue" style={{ padding: '12px 20px 10px', borderBottom: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13 }}>
          <span style={{ fontWeight: 500 }}>Queue</span>
          <span style={{ color: 'var(--t3)' }}>{count}</span>
          {pm?.running
            ? <button className="btn btn-ghost" style={{ height: 26, fontSize: 12, marginLeft: 'auto' }} title="A look-only session walking every page" onClick={() => go(`/sessions/${pm.running}`)}>Walking through the app…</button>
            : null}
          <button className="btn" disabled={!!busy} style={{ height: 26, fontSize: 12, marginLeft: pm?.running ? undefined : 'auto' }} title={`Fixes every open feedback item, cleans up the repo, skills, your rules and KwikScout grades, then walks through the app.${next == null ? '' : ` Runs by itself ${next === 0 ? 'now (due)' : `in ${next} day${next === 1 ? '' : 's'}`}.`}${lastAt ? ` Last walkthrough ${age(lastAt)} ago found ${found.length}.` : ''}`} onClick={() => void act('maint', async () => { await api('POST', '/api/maintenance/run'); toast('Maintenance sent to the Maintainer: feedback, cleanup, then a walkthrough'); })}>Run maintenance</button>
        </div>
        <div style={{ maxHeight: 216, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
          {count === 0 && <div style={{ fontSize: 13, color: 'var(--t3)', padding: '4px 0' }}>Queue empty.</div>}
          {branches.map((b) => (
            <div key={b.name} className="row" style={{ padding: '6px 8px' }} title={b.commits.join('\n')}>
              <span style={{ width: 74, flex: 'none', display: 'flex' }}><Chip label="Branch" tone="grey" /></span>
              <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {b.name} · {b.commits.length} change{b.commits.length === 1 ? '' : 's'}: <span style={{ color: 'var(--t3)' }}>{b.commits.join(' · ')}</span>
              </span>
              <span style={{ fontSize: 12, color: 'var(--t3)' }}>{age(b.at)}</span>
              <button className="btn" style={{ height: 26, fontSize: 12 }} disabled={!!busy} title="The Maintainer lists each change with take / skip and why; only what you pick goes into main"
                onClick={() => void act(`b${b.name}`, async () => { await api('POST', '/api/update/review', { branch: b.name }); toast(`${b.name} sent to the Maintainer`); })}>Review</button>
            </div>
          ))}
          {proposals.map((p) => (
            <div key={`p${p.id}`}>
              <div className="row" role="button" tabIndex={0} style={{ padding: '6px 8px' }} onClick={() => setOpen(open === p.id ? null : p.id)} onKeyDown={(e) => { if (e.key === 'Enter') setOpen(open === p.id ? null : p.id); }}>
                <span style={{ width: 74, flex: 'none', display: 'flex' }}><Chip label={`Found · ${p.impact}`} tone="accent" /></span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.title}</span>
                <span style={{ display: 'flex', gap: 6 }} onClick={(e) => e.stopPropagation()}>
                  <button className="btn btn-primary" style={{ height: 26, fontSize: 12 }} disabled={!!busy} onClick={() => void act(`a${p.id}`, async () => { await api('POST', `/api/pm/${p.id}/accept`); toast(`#${p.id} sent to the Maintainer`); })}>Accept</button>
                  <button className="btn" style={{ height: 26, fontSize: 12 }} disabled={!!busy} onClick={() => void act(`r${p.id}`, () => api('POST', `/api/pm/${p.id}/reject`))}>Reject</button>
                </span>
              </div>
              {open === p.id && <div style={{ padding: '2px 8px 8px 90px', fontSize: 13, color: 'var(--t2)', display: 'flex', flexDirection: 'column', gap: 4 }}><span>{p.detail}</span><span style={{ color: 'var(--t3)' }}>Evidence: {p.evidence}</span></div>}
            </div>
          ))}
          {feedback.map((f) => (
            <div key={`f${f.id}`} className="row" role="button" tabIndex={0} style={{ padding: '6px 8px' }} onClick={() => go(`/dev/feedback/${f.id}`)} onKeyDown={(e) => { if (e.key === 'Enter') go(`/dev/feedback/${f.id}`); }}>
              <span style={{ width: 74, flex: 'none', display: 'flex' }}><Chip label={f.source === 'auto' ? 'Auto' : 'Feedback'} tone="warn" /></span>
              <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>#{f.id} {noteTitle(f.note)}</span>
              <span style={{ fontSize: 12, color: 'var(--t3)' }}>{age(f.last_seen_at)}</span>
              <span onClick={(e) => e.stopPropagation()}>
                {f.status === 'in_progress'
                  ? <span style={{ fontSize: 12, color: 'var(--accent)', padding: '0 8px' }}>Fixing</span>
                  : <button className="btn" style={{ height: 26, fontSize: 12 }} disabled={!!busy} onClick={() => void act(`f${f.id}`, () => fixWithConsoleDev([f.id]))}>Fix</button>}
              </span>
            </div>
          ))}
        </div>
      </section>
      <SessionPage id={devId} />
    </div>
  );
}
