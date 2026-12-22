// Machine: memory pressure and swap (sampled every 30 s), heavy apps, leftover processes from stopped sessions and the
// freeze recorder (24 h). Quit and Kill always ask first; stopping idle sessions at yellow happens on its own.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { Modal } from '../terminals/Modal.tsx';
import { toast } from '../terminals/toast.ts';
import { age, hhmm } from '../ui.tsx';
import { Treemap, type Block } from './Treemap.tsx';

type Level = 'green' | 'yellow' | 'red';
interface App { name: string; mb: number; pids: number }
interface Sample { at: string; level: Level; used_pct: number | null; swap_mb: number | null; swap_total_mb: number | null; ws_mb: number; sessions: number; top: App[]; disk_free_gb?: number | null; disk_total_gb?: number | null }
interface Leftover { pid: number; command: string; cwd: string; mb: number; session: { id: number; name: string } }
interface MachineEvent { kind: 'freeze' | 'restart' | 'red'; at: string; until: string | null; before: Sample }
interface Status { sample: Sample | null; mem_gb: number | null; apps: App[]; mem: App[]; leftovers: Leftover[]; live: number; max_live: number; events: MachineEvent[]; flags: { key: string; text: string }[]; disk_items: DiskItem[] | null; stops: { at: string; session: string; level: string; swap_mb: number | null }[] }
interface DiskItem { key: string; label: string; detail: string; gb: number }

const COLOR: Record<Level, string> = { green: 'var(--ok)', yellow: 'var(--warn)', red: '#F26B6B' };
const gb = (mb: number | null) => (mb == null ? '—' : mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
const EVENT: Record<MachineEvent['kind'], string> = { freeze: 'Freeze', restart: 'Mac restarted', red: 'Pressure red' };

function Section({ title, children, note }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '0 4px' }}>
        <span style={{ fontSize: 13, fontWeight: 500 }}>{title}</span>
        {note && <span style={{ fontSize: 12, color: 'var(--t3)' }}>{note}</span>}
      </div>
      {children}
    </section>
  );
}

const Row = ({ children }: { children: React.ReactNode }) => <div className="row" style={{ cursor: 'default' }}>{children}</div>;

/** Stay awake with the lid closed: pmset disablesleep, behind the macOS password prompt. Amber while on (easy to forget). */
function AwakeRow({ awake, onChange }: { awake: { on: boolean; since: string | null } | undefined; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const on = !!awake?.on;
  const flip = () => { setBusy(true); api('POST', '/api/machine/awake', { on: !on }).catch((e) => toast((e as Error).message, 'danger')).finally(() => { setBusy(false); onChange(); }); };
  return (
    <div className="card" style={{ padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 16 }}>
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 14, fontWeight: 500 }}>Stay awake with lid closed{on && <span style={{ color: 'var(--warn)', fontWeight: 400 }}>{awake?.since ? ` · on for ${age(awake.since)}` : ' · on'}</span>}</span>
        <span style={{ fontSize: 12, color: 'var(--t3)' }}>Sessions keep running with the lid shut. macOS asks for your password. While on, the Mac never sleeps, even on battery.</span>
      </span>
      <button role="switch" aria-checked={on} aria-label="Stay awake with lid closed" className="btn" disabled={busy || !awake} onClick={flip}>
        <span style={{ width: 28, height: 16, borderRadius: 999, position: 'relative', display: 'inline-block', flex: 'none', transition: 'background .2s', background: on ? '#F0B35A' : '#34343C' }}>
          <span style={{ position: 'absolute', top: 2, width: 12, height: 12, borderRadius: '50%', background: '#FFFFFF', transition: 'left .2s', boxShadow: '0 1px 2px rgba(0,0,0,.4)', left: on ? 14 : 2 }} />
        </span>
        {busy ? 'Waiting for password…' : on ? 'On' : 'Off'}
      </button>
    </div>
  );
}

/** Apps, Workstation's own sessions and the rest (system, everything not in an app), so the blocks add up to what's in use. */
function memBlocks(st: Status, quit: (name: string) => void): Block[] {
  const s = st.sample;
  const used = s?.used_pct != null && st.mem_gb ? Math.round((s.used_pct / 100) * st.mem_gb * 1024) : 0;
  const apps: Block[] = st.mem.filter((a) => a.mb >= 200).map((a) => ({ key: a.name, label: a.name, mb: a.mb, tone: a.mb >= 3072 ? 'rgba(240,179,90,.28)' : 'rgba(142,149,255,.22)', quit: a.mb >= 1024 ? () => quit(a.name) : undefined }));
  const ws: Block = { key: 'ws', label: `Workstation · ${st.live} session${st.live === 1 ? "" : "s"}`, mb: s?.ws_mb ?? 0, tone: 'rgba(91,212,154,.22)', href: '#/sessions' };
  const rest = used - apps.reduce((n, b) => n + b.mb, 0) - ws.mb;
  return [...apps, ws, ...(rest > 0 ? [{ key: 'rest', label: 'System and other', mb: rest, tone: 'var(--surface-2)' }] : [])];
}

export function MachinePage({ awake, onAwake }: { awake: { on: boolean; since: string | null } | undefined; onAwake: () => void }) {
  const [st, setSt] = useState<Status | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; text: string; run: () => Promise<unknown> } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => api<Status>('GET', '/api/machine').then((s) => { setSt(s); setErr(null); }, (e) => setErr((e as Error).message)), []);
  useEffect(() => { void load(); const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 30_000); return () => clearInterval(t); }, [load]);

  const s = st?.sample;
  return (
    <main style={{ maxWidth: 980, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '40px 40px 48px', display: 'flex', flexDirection: 'column', gap: 28 }}>
      {!st ? <div style={{ color: 'var(--t3)', fontSize: 13 }}>{err ? `Can’t read the machine: ${err}` : 'Loading…'}</div> : <>
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
            <h2 style={{ margin: 0, fontSize: 28, lineHeight: '36px', fontWeight: 600, letterSpacing: '-.028em' }}>Memory pressure <span style={{ color: s ? COLOR[s.level] : 'var(--t3)' }}>{s?.level ?? '—'}</span></h2>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--t3)' }}>{s ? `sampled ${hhmm(s.at)}, every 30 s` : ''}</span>
          </div>
          <div style={{ height: 6, background: 'var(--line)', borderRadius: 999, overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${s?.used_pct ?? 0}%`, background: s ? COLOR[s.level] : 'var(--t3)', borderRadius: 999 }} />
          </div>
          <div style={{ display: 'flex', gap: 24, fontSize: 13, color: 'var(--t2)', flexWrap: 'wrap' }}>
            <span>{s?.used_pct ?? '—'}% of {st.mem_gb ?? '—'} GB in use</span>
            <span>Swap {gb(s?.swap_mb ?? null)}{s?.swap_total_mb ? ` of ${gb(s.swap_total_mb)}` : ''}</span>
            <span style={{ color: s?.disk_free_gb != null && s.disk_free_gb < 10 ? 'var(--warn)' : undefined }}>Disk {s?.disk_free_gb ?? '—'} GB free{s?.disk_total_gb ? ` of ${s.disk_total_gb} GB` : ''}</span>
            <span>Workstation {gb(s?.ws_mb ?? null)}</span>
            <span>{st.live} of {st.max_live} sessions live</span>
          </div>
          <div className="card" style={{ padding: '8px 14px', display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: st.flags.length ? 'var(--warn)' : 'var(--ok)' }}>
            {st.flags.length ? st.flags.map((f) => <span key={f.key}>{f.text}</span>) : <span>All green: nothing to flag.</span>}
          </div>
          <AwakeRow awake={awake} onChange={onAwake} />
        </section>

        {st.flags.some((f) => f.key === 'disk') && (
          <Section title="Free up disk" note={st.disk_items?.length ? `about ${st.disk_items.reduce((n, d) => n + d.gb, 0).toFixed(1)} GB can be cleared safely` : 'safe to clear: caches rebuild, node_modules come back with npm install'}>
            <div className="card" style={{ padding: 4 }}>
              {st.disk_items == null ? <div style={{ padding: '6px 14px', fontSize: 13, color: 'var(--t3)' }}>Measuring what can be cleared… (a minute or two)</div>
                : st.disk_items.length ? st.disk_items.map((d) => (
                  <Row key={d.key}>
                    <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                      <span style={{ fontSize: 14, fontWeight: 500 }}>{d.label}</span>
                      <span style={{ fontSize: 12, color: 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={d.detail}>{d.detail}</span>
                    </span>
                    <span style={{ fontSize: 13, color: 'var(--t2)', width: 80, textAlign: 'right' }}>{d.gb} GB</span>
                    <button className="btn" style={{ height: 28 }} disabled={clearing != null} onClick={() => setConfirm({ title: `Clear ${d.label}?`, text: `Deletes ${d.gb} GB. ${d.detail}.`, run: () => { setClearing(d.key); return api('POST', '/api/machine/clean', { key: d.key }).finally(() => setClearing(null)); } })}>{clearing === d.key ? 'Clearing…' : 'Clear'}</button>
                  </Row>
                )) : <div style={{ padding: '6px 14px', fontSize: 13, color: 'var(--t3)' }}>Nothing safe left to clear. The rest is apps and your repos: Chrome, the Claude app and Docker (Colima) are the big ones.</div>}
            </div>
          </Section>
        )}

        <Section title="Memory" note="by app; Quit on any app using 1 GB or more">
          <Treemap blocks={memBlocks(st, (a) => setConfirm({ title: `Quit ${a}?`, text: `${a} is asked to quit, as with ⌘Q: it may ask to save first.`, run: () => api('POST', '/api/machine/quit', { name: a }) }))} />
        </Section>

        {st.leftovers.length > 0 && (
        <Section title="Leftover processes" note="still running after their session stopped">
          <div className="card" style={{ padding: 4 }}>
            {st.leftovers.map((l) => (
              <Row key={l.pid}>
                <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontSize: 14, fontWeight: 500 }}>{l.command} <span style={{ color: 'var(--t3)', fontWeight: 400 }}>pid {l.pid}</span></span>
                  <span style={{ fontSize: 12, color: 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>from {l.session.name} · {l.cwd}</span>
                </span>
                <span style={{ fontSize: 13, color: 'var(--t2)', width: 80, textAlign: 'right' }}>{gb(l.mb)}</span>
                <button className="btn" style={{ height: 28 }} onClick={() => setConfirm({ title: `Kill ${l.command} (pid ${l.pid})?`, text: `Started by ${l.session.name}, which is no longer running.`, run: () => api('POST', '/api/machine/kill', { pid: l.pid }) })}>Kill</button>
              </Row>
            ))}
          </div>
        </Section>
        )}

        {st.stops.length > 0 && <StopsSummary stops={st.stops} />}

        <Section title="Freeze recorder" note="last 24 h: freezes, Mac restarts and red pressure, with what was using memory just before">
          <div className="card" style={{ padding: 4 }}>
            {st.events.length ? st.events.map((e) => {
              const k = `${e.kind}:${e.at}`;
              return (
                <div key={k}>
                  <div className="row" role="button" tabIndex={0} onClick={() => setOpen(open === k ? null : k)} onKeyDown={(ev) => { if (ev.key === 'Enter') setOpen(open === k ? null : k); }}>
                    <span style={{ width: 110, fontSize: 13, fontWeight: 500, color: e.kind === 'freeze' || e.kind === 'red' ? '#F59A9A' : 'var(--t1)' }}>{EVENT[e.kind]}</span>
                    <span style={{ flex: 1, fontSize: 13, color: 'var(--t2)' }}>
                      {hhmm(e.at)}{e.until ? `–${hhmm(e.until)}` : ''} · {e.before.top.slice(0, 2).map((a) => `${a.name} ${gb(a.mb)}`).join(', ')}, {e.before.sessions} Claude sessions
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--t3)' }}>{age(e.at)}</span>
                  </div>
                  {open === k && (
                    <div style={{ padding: '4px 16px 12px 126px', fontSize: 13, color: 'var(--t2)', display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span>Pressure {e.before.level}, {e.before.used_pct ?? '—'}% in use, swap {gb(e.before.swap_mb)}, Workstation {gb(e.before.ws_mb)}</span>
                      {e.before.top.map((a) => <span key={a.name}>{a.name} · {gb(a.mb)}</span>)}
                    </div>
                  )}
                </div>
              );
            }) : <div style={{ padding: '6px 14px', fontSize: 13, color: 'var(--t3)' }}>No freeze in the last 24 h.</div>}
          </div>
        </Section>
      </>}
      {confirm && (
        <Modal title={confirm.title} subtitle={confirm.text} width={440} onClose={() => setConfirm(null)}>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost" data-autofocus onClick={() => setConfirm(null)}>Cancel</button>
            <button className="btn btn-primary" onClick={() => { const c = confirm; setConfirm(null); void c.run().then(() => { toast('Done'); return load(); }, (e) => toast((e as Error).message, 'danger')); }}>{confirm.title.split(' ')[0]}</button>
          </div>
        </Modal>
      )}
    </main>
  );
}

/** Memory relief over the last 24 h as one line: how many stops, which sessions; the times only on a click (#128: the list ran 30 rows). */
function StopsSummary({ stops }: { stops: Status['stops'] }) {
  const [open, setOpen] = useState(false);
  const by = new Map<string, number>();
  for (const x of stops) by.set(x.session, (by.get(x.session) ?? 0) + 1);
  const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, 3);
  return (
    <div className="card" style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', fontSize: 13 }}>
        <span style={{ fontWeight: 500 }}>Stopped for memory · {stops.length} in 24 h</span>
        <span style={{ color: 'var(--t3)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{top.map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(' · ')}{by.size > 3 ? ` · ${by.size - 3} more` : ''}</span>
        <button className="btn btn-ghost" style={{ height: 24, fontSize: 12, padding: '0 6px' }} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide times' : 'Times'}</button>
      </div>
      {open && <div style={{ fontSize: 12, color: 'var(--t3)', lineHeight: '20px' }}>{stops.map((x) => `${hhmm(x.at)} ${x.session}`).join(' · ')}</div>}
    </div>
  );
}
