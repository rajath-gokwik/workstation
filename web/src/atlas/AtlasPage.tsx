// Atlas: what Workstation knows, in two kinds (22 Dec). Facts say what is true (each under one topic, or General);
// skills say how to work. The sky shows you, your topics (sized by sessions) and the crew (Scribe, Briefer, Maintainer).
// Under it, without a click: General facts and every skill by owner. A topic opens its facts, its sessions (click one to
// open or resume it) and exactly what a new session on it is told. The rail holds what needs a check, the crew's log with
// Undo, and Chat (one session about how all this is organised). Data: GET /api/atlas.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, subscribe } from '../api.ts';
import { toast } from '../terminals/toast.ts';
import { COL, createSky, type Sky, type SkyTopic } from './sky.ts';
import type { AtlasData, Decision, Fact, Item, SessionRef, Skill, SkillGroup, Topic } from './types.ts';
import './atlas.css';

const DAY = 864e5;
const err = (e: unknown) => toast((e as Error).message, 'danger');
const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');
const date = (at: string) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const BY: Record<string, string> = { sleep: 'Scribe', maintenance: 'Maintenance pass' };
const by = (b: string) => BY[b] ?? (b.startsWith('session:') || b.startsWith('issue:') ? 'a session' : b);
const go = (terminal: number) => { location.hash = `#/sessions/${terminal}`; };

/** Facts as a newspaper column: the statement, then where it came from and who wrote it. */
function Facts({ facts, show = 6, empty }: { facts: Fact[]; show?: number; empty: string }) {
  const [all, setAll] = useState(false);
  if (!facts.length) return <p className="at-empty">{empty}</p>;
  return (
    <>
      <ul className="at-facts">
        {(all ? facts : facts.slice(0, show)).map((f) => (
          <li key={f.id}>
            <p>{f.text}</p>
            <span>{f.source} · {by(f.by)}, {date(f.at)}{f.replaces ? ` · corrects #${f.replaces}` : ''}</span>
          </li>
        ))}
      </ul>
      {facts.length > show && <button className="at-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${facts.length}`}</button>}
    </>
  );
}

function Sessions({ sessions }: { sessions: SessionRef[] }) {
  const [all, setAll] = useState(false), [busy, setBusy] = useState<string | null>(null);
  if (!sessions.length) return <p className="at-empty">No sessions on this topic in the last 30 days.</p>;
  const open = (s: SessionRef) => {
    if (s.terminal != null) return go(s.terminal);
    setBusy(s.sid);
    api<{ terminal: number }>('POST', '/api/atlas/sessions/open', { sid: s.sid }).then((r) => go(r.terminal), err).finally(() => setBusy(null));
  };
  return (
    <>
      <ul className="at-sess">
        {(all ? sessions : sessions.slice(0, 8)).map((s) => (
          <li key={s.sid}>
            <button onClick={() => open(s)} disabled={busy === s.sid} title={s.terminal != null ? 'Open its session' : 'Resume it in a new Workstation session'}>
              <time>{date(s.started)}</time>
              <b>{s.title}</b>
              {s.sub ? <span className="sub">{s.sub}</span> : <span>{s.cwd ? tilde(s.cwd) : ''}</span>}
            </button>
          </li>
        ))}
      </ul>
      {sessions.length > 8 && <button className="at-more" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${sessions.length}`}</button>}
    </>
  );
}

function TopicPanel({ t }: { t: Topic }) {
  return (
    <section className="at-topic">
      <header>
        <h2>{t.name}</h2>
        <p>{t.sum}</p>
        <div className="at-chips">
          <span>{t.facts.length} fact{t.facts.length === 1 ? '' : 's'}</span>
          <span>{t.sessions.length} session{t.sessions.length === 1 ? '' : 's'} in 30 days</span>
          {t.skill && <span className="sk" title="The skill section about this topic">Rules: {t.skill}</span>}
        </div>
      </header>
      <div className="at-cols">
        <div><h3>Facts</h3><Facts facts={t.facts} show={8} empty="No facts on this topic yet. Sessions add them with brain_write; the Scribe adds them each night." /></div>
        <div><h3>Sessions</h3><Sessions sessions={t.sessions} /></div>
      </div>
      <details className="at-brief">
        <summary>What a new session on {t.sh} is told</summary>
        <pre>{t.briefing}</pre>
        <p className="at-note">Plus every General fact. The Briefer adds this when a session's name or description mentions the topic.</p>
      </details>
    </section>
  );
}

function SkillRow({ s }: { s: Skill }) {
  const [open, setOpen] = useState(false);
  const secs = s.files.reduce((n, f) => n + f.sections.length, 0);
  return (
    <li className={open ? 'on' : ''}>
      <button onClick={() => setOpen(!open)} aria-expanded={open}>
        <b>{s.name}</b>
        <span>{s.desc}</span>
        <em>{secs} section{secs === 1 ? '' : 's'}</em>
      </button>
      {open && (
        <div className="at-secs">
          {s.files.map((f) => (
            <div key={f.file}><code>{f.file}</code>{f.sections.length ? f.sections.map((x) => <span key={x}>{x}</span>) : <span className="none">no sections</span>}</div>
          ))}
          <code className="path" title="Copy" onClick={() => void navigator.clipboard?.writeText(s.path).then(() => toast('Copied'))}>{tilde(s.path)}</code>
        </div>
      )}
    </li>
  );
}

function Skills({ groups }: { groups: SkillGroup[] }) {
  return (
    <div className="at-skills">
      {groups.map((g) => (
        <div key={`${g.id}-${g.name}`}>
          <h4>{g.name}</h4>
          <ul>{g.skills.map((s) => <SkillRow key={s.path} s={s} />)}</ul>
        </div>
      ))}
    </div>
  );
}

function SaveKey({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState(''), [purpose, setPurpose] = useState(''), [value, setValue] = useState(''), [busy, setBusy] = useState(false);
  const save = () => { setBusy(true); api('POST', '/api/atlas/keys', { name, purpose, value }).then(() => { setName(''); setPurpose(''); setValue(''); toast('Saved in the Keychain'); onDone(); }, err).finally(() => setBusy(false)); };
  return (
    <form className="at-key" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <input id="at-key-name" className="input" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Key name" />
      <input id="at-key-purpose" className="input" placeholder="What it's for" value={purpose} onChange={(e) => setPurpose(e.target.value)} aria-label="What it's for" />
      <input className="input" type="password" autoComplete="off" placeholder="Value" value={value} onChange={(e) => setValue(e.target.value)} aria-label="Key value" />
      <button className="btn" disabled={busy || !name.trim() || !value}>Save key</button>
      <span className="at-note">Stored in the Keychain; Atlas never shows it. Sessions use it with one keypress.</span>
    </form>
  );
}

const REF: { area: Item['area']; name: string }[] = [{ area: 'data', name: 'Data sources' }, { area: 'tools', name: 'Tools' }, { area: 'keys', name: 'Keys' }];

function Reference({ items, onReload }: { items: Item[]; onReload: () => void }) {
  return (
    <details className="at-ref">
      <summary><b>Data sources, tools and keys</b><span>{items.length} · what sessions can reach; Save key is here</span></summary>
      {REF.map((r) => (
        <div key={r.area} className="at-refg">
          <h4><i style={{ background: COL[r.area] }} />{r.name}</h4>
          {r.area === 'keys' && <SaveKey onDone={onReload} />}
          <ul>{items.filter((i) => i.area === r.area).map((i) => <li key={i.id}><b>{i.title}</b><span>{i.sum}</span></li>)}</ul>
        </div>
      ))}
    </details>
  );
}

function Ask({ d, onAct }: { d: Decision; onAct: (d: Decision, how: 'accept' | 'skip') => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const act = (how: 'accept' | 'skip') => { setBusy(true); void onAct(d, how).finally(() => setBusy(false)); };
  return (
    <div className="at-dec">
      <div className="dt">{d.title}</div>
      {d.why && <div className="why"><b>Check</b> {d.why}</div>}
      <div className="acts">
        <button className="btn btn-primary sm" disabled={busy} onClick={() => act('accept')}>Apply</button>
        <button className="btn sm" disabled={busy} onClick={() => act('skip')}>Skip</button>
      </div>
    </div>
  );
}

function Rail({ d, onAct, onUndo }: { d: AtlasData; onAct: (d: Decision, how: 'accept' | 'skip') => Promise<void>; onUndo: (d: Decision) => void }) {
  const ask = d.decisions.filter((x) => x.status === 'open'), done = d.decisions.filter((x) => x.status === 'auto');
  const [doneOpen, setDoneOpen] = useState(false), [busy, setBusy] = useState(false);
  const chat = () => { setBusy(true); api<{ terminal: number }>('POST', '/api/atlas/chat').then((r) => go(r.terminal), err).finally(() => setBusy(false)); };
  return (
    <aside className="at-rail" aria-live="polite">
      {ask.length > 0 ? <><div className="rh">Needs your check <b>{ask.length}</b></div>{ask.map((x) => <Ask key={x.id} d={x} onAct={onAct} />)}</>
        : <div className="at-clear"><b>Nothing needs you</b><span>The crew applies its own changes. Only a change you must check by hand shows up here.</span></div>}
      <button className="rh tog" onClick={() => setDoneOpen(!doneOpen)} aria-expanded={doneOpen} disabled={done.length <= 3}>Done by the crew <b>{done.length}</b>{done.length > 3 && <span>{doneOpen ? 'show fewer' : 'show all'}</span>}</button>
      {done.length > 0 && <div className="at-log">{(doneOpen ? done : done.slice(0, 3)).map((x) => (
        <div key={x.id} className="at-dec dn"><div><div className="dt">{x.title}</div><span className="by">{by(x.by)} · {date(x.at)}</span></div><button className="undo" onClick={() => onUndo(x)}>Undo</button></div>
      ))}</div>}
      <div className="at-crew">
        {d.crew.map((c) => <div key={c.id}><span className="av sm">{c.ini}</span><div><b>{c.name}</b><span>{c.line}</span></div></div>)}
      </div>
      <button className="btn wide" disabled={busy} onClick={chat}>Chat about how this is organised</button>
    </aside>
  );
}

export function AtlasPage() {
  const [d, setD] = useState<AtlasData | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null); // topic id or null
  const load = useCallback(() => api<AtlasData>('GET', '/api/atlas').then((x) => { setD(x); setLoadErr(null); }, (e) => setLoadErr((e as Error).message)), []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => subscribe((e) => { if (e.type === 'atlas' || e.type === 'status') void load(); }), [load]);

  // The sky's stars: a topic's size = its sessions; hovering lists its newest facts.
  const topics: SkyTopic[] = useMemo(() => (d?.topics ?? []).map((t) => ({
    id: t.id, name: t.name, sh: t.sh, sum: t.sum, dates: t.sessions.map((s) => Date.parse(s.started)).filter(Number.isFinite).sort((a, b) => a - b),
    items: t.facts.map((f) => ({ id: `fact:${f.id}`, area: 'memory' as const, title: f.text.split(/(?<=\.)\s/)[0].slice(0, 80), sum: f.text, ref: '', topic: t.id, at: f.at, fresh: false })),
  })).sort((a, b) => b.dates.length - a.dates.length), [d]);
  const facts = (d?.general.length ?? 0) + (d?.topics ?? []).reduce((n, t) => n + t.facts.length, 0);

  const canvas = useRef<HTMLCanvasElement>(null), wrap = useRef<HTMLDivElement>(null), sky = useRef<Sky | null>(null);
  useEffect(() => {
    if (!canvas.current || !wrap.current) return;
    const s = createSky(canvas.current, wrap.current, (id) => setOpen(id)); sky.current = s;
    return () => { s.destroy(); sky.current = null; };
  }, [d != null]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    sky.current?.set({ topics, crew: d?.crew ?? [], known: facts, ask: (d?.decisions ?? []).filter((x) => x.status === 'open').length, open });
  }, [topics, d, facts, open]);

  // Replay (his click only; it played by itself on open and looked jittery, 22 Dec): the month grows, then the crew fly
  // to the topics they just wrote facts for.
  const replay = useCallback(async () => {
    const s = sky.current; if (!s || !d) return;
    setOpen(null); await new Promise((r) => setTimeout(r, 60)); await s.replay();
    // Then the crew fly to the topics they wrote facts for in the last two days (the Scribe at night, the Maintainer in a pass).
    const CREW: Record<string, string> = { sleep: 'sleep', maintenance: 'maintainer' };
    const trips = d.topics.flatMap((t) => t.facts.filter((f) => CREW[f.by] && Date.now() - Date.parse(f.at) < 2 * DAY).slice(0, 1).map((f) => ({ crew: CREW[f.by], topic: t.id, at: f.at })));
    for (const x of trips.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 4)) await s.trip(x.crew, x.topic);
  }, [d]);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(null); }; addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, []);

  const act = async (x: Decision, how: 'accept' | 'skip') => {
    try { await api('POST', `/api/atlas/decisions/${encodeURIComponent(x.id)}/${how}`); await load(); } catch (e) { err(e); }
  };
  const undo = (x: Decision) => void api('POST', `/api/atlas/decisions/${encodeURIComponent(x.id)}/undo`).then(load, err);

  if (!d) return <main className="at-page"><div className="at-note" style={{ padding: 40 }}>{loadErr ?? 'Loading…'}</div></main>;
  const openT = d.topics.find((t) => t.id === open);
  return (
    <main className="at-page">
      <div className="at-app">
        <div className={`at-main${open ? ' focus' : ''}`}>
          <div className="at-sky" ref={wrap}>
            <canvas ref={canvas} aria-label="Your topics, sized by how many sessions were about each" />
            {open && <button className="btn sm at-back" onClick={() => setOpen(null)}>← All topics</button>}
            {!open && <button className="btn sm at-replay" onClick={() => void replay()}>▶ Replay 30 days</button>}
          </div>
          {openT ? <TopicPanel t={openT} /> : (
            <div className="at-general">
              <section>
                <h3>General facts <b>{d.general.length}</b></h3>
                <p className="at-note">Every new session is told these. Topic facts live in each topic.</p>
                <Facts facts={d.general} empty="No general facts yet: facts about you, the team, tools and environments go here." />
              </section>
              <section>
                <h3>Skills</h3>
                <p className="at-note">How to work. Claude loads a skill when its description fits the task; Personal is read by every session.</p>
                <Skills groups={d.skills} />
              </section>
            </div>
          )}
          {!openT && <Reference items={d.ref} onReload={() => void load()} />}
        </div>
        <Rail d={d} onAct={act} onUndo={undo} />
      </div>
    </main>
  );
}
