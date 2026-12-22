// The Guide: how the console works — live, searchable, every flow, linked to code.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { Md } from '../render/render.tsx';
import { go, hhmm } from '../ui.tsx';
import {
  buildIndex, guideHref, loadContent, searchIndex, SECTIONS,
  type GuideContent, type GuideDoc, type Hit, type Live, type SectionId, type StateGraph,
} from './data.ts';
import { SequenceDiagram, StepInspector } from './SequenceDiagram.tsx';
import { GROUP_COLOR, StateDiagram } from './StateDiagram.tsx';
import { badgeFor, fmtUptime, SystemMap } from './SystemMap.tsx';
import './guide.css';

const typing = (e: KeyboardEvent) => !!(e.target as HTMLElement | null)?.closest('input,textarea,[contenteditable]');

// ---------------------------------------------------------------------------------------------------------
// Source viewer

function SourceModal({ path, onClose }: { path: string; onClose: () => void }) {
  const [src, setSrc] = useState<{ text?: string; error?: string; planned?: boolean } | null>(null);
  useEffect(() => {
    fetch(`/api/guide/source?path=${encodeURIComponent(path)}`, { headers: { authorization: `Bearer ${window.__ONCALL_TOKEN__ ?? ''}` } })
      .then((r) => r.json()).then(setSrc, (e) => setSrc({ error: (e as Error).message }));
  }, [path]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [onClose]);
  return (
    <div className="g-modal" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={path} className="card" style={{ width: 'min(1040px, 100%)', maxHeight: '86vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
          <span className="mono" style={{ fontSize: 13, color: 'var(--t1)' }}>{path}</span>
          {src?.text != null && <span style={{ fontSize: 12, color: 'var(--t3)' }}>{src.text.split('\n').length} lines</span>}
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
            <button className="btn btn-ghost" style={{ height: 28, fontSize: 12 }} onClick={() => void navigator.clipboard.writeText(path)}>Copy path</button>
            <button className="btn" style={{ height: 28, fontSize: 12 }} onClick={onClose}>Close <span className="kbd">esc</span></button>
          </span>
        </div>
        <div style={{ overflow: 'auto', padding: '12px 4px', background: '#07070A' }}>
          {!src && <div style={{ padding: 16, color: 'var(--t3)' }}>Loading…</div>}
          {src?.planned && <div style={{ padding: 16, color: 'var(--t2)', fontSize: 14 }}>Not in this build yet — this file belongs to a part of Workstation built separately (see DESIGN.md).</div>}
          {src?.error && !src.planned && <div style={{ padding: 16, color: '#F59A9A', fontSize: 14 }}>{src.error}</div>}
          {src?.text != null && <pre className="g-code">{src.text.split('\n').map((l, i) => <span key={i}>{l || ' '}</span>)}</pre>}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------
// Search

function GuideSearch({ index }: { index: ReturnType<typeof buildIndex> }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  const hits: Hit[] = useMemo(() => searchIndex(index, q, 24), [index, q]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === '/' && !typing(e)) { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  useEffect(() => setSel(0), [q]);
  const pick = (h: Hit | undefined) => { if (!h) return; setOpen(false); setQ(''); ref.current?.blur(); location.hash = h.href.slice(1); };
  return (
    <div className="g-search" style={{ flex: '1 1 360px', maxWidth: 520 }}>
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--t3)" strokeWidth="1.8" strokeLinecap="round" style={{ position: 'absolute', left: 11, top: 10 }}><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
      <input ref={ref} value={q} placeholder="Search the Guide — flows, banners, settings, files…  ( / )" aria-label="Search the Guide"
        onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, hits.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
          else if (e.key === 'Enter') pick(hits[sel]);
          else if (e.key === 'Escape') { setQ(''); ref.current?.blur(); }
        }} />
      {open && q.trim() && (
        <div className="card g-hits" role="listbox" aria-label="Search results">
          {hits.length === 0 && <div style={{ padding: 12, fontSize: 13, color: 'var(--t3)' }}>Nothing found for “{q}”.</div>}
          {hits.map((h, i) => (
            <a key={h.key} href={h.href} className="g-hit" role="option" aria-selected={i === sel} onMouseDown={(e) => { e.preventDefault(); pick(h); }}>
              <span style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                <span style={{ fontSize: 13.5, color: 'var(--t1)', fontWeight: 500 }}>{h.title}</span>
                <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--t3)', flex: 'none' }}>{h.sectionTitle}</span>
              </span>
              {h.snippet && <span style={{ fontSize: 12, lineHeight: '17px', color: 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.snippet}</span>}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------
// Sections

function Header({ eyebrow, title, lead }: { eyebrow: string; title: string; lead?: string }) {
  return (
    <header style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="g-eyebrow">{eyebrow}</div>
      <h1 className="g-h1">{title}</h1>
      {lead && <p className="g-lead">{lead}</p>}
    </header>
  );
}

function useScrollToItem(item: string | undefined, deps: unknown[]) {
  useEffect(() => {
    if (!item) { window.scrollTo({ top: 0 }); return; }
    // Jump (no smooth scroll: it gets interrupted while content above is still laying out), then once more after it settles.
    const go = () => document.getElementById(`g-${item}`)?.scrollIntoView({ block: 'start' });
    const t1 = setTimeout(go, 60);
    const t2 = setTimeout(go, 450);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [item, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
}

function Overview({ c, live, item, onFile }: { c: GuideContent; live: Live | null; item?: string; onFile: (p: string) => void }) {
  const [sel, setSel] = useState<string | null>(item && c.map.nodes.some((n) => n.id === item) ? item : 'server');
  useEffect(() => { if (item && c.map.nodes.some((n) => n.id === item)) setSel(item); }, [item, c.map.nodes]);
  const node = c.map.nodes.find((n) => n.id === sel) ?? null;
  const doc = c.docs.find((d) => d.section === 'overview');
  // An overview section (Explain this page → #/guide/overview/maintainer) scrolls into view; a map node id selects the node.
  useScrollToItem(item && doc?.items.some((it) => it.id === item) ? item : undefined, [doc]);
  const b = node ? badgeFor(node.status, live) : null;
  const health: [string, string, string?][] = live ? [
    ['Version', `${live.version.sha ?? '?'}${live.version.branch ? ` · ${live.version.branch}` : ''}`],
    ['Up', fmtUptime(live.uptimeSec)],
    ['Tool policy', live.policy.status, live.policy.status === 'ok' ? '#5BD49A' : live.policy.status === 'failed' ? '#F26B6B' : '#F0B35A'],
    ['Watcher', live.watcher.on ? 'on' : live.watcher.banner ? 'paused' : 'off', live.watcher.on ? '#5BD49A' : undefined],
    ['Executor', live.executorLive ? 'LIVE' : 'dry run', live.executorLive ? '#F26B6B' : '#5BD49A'],
    ['Claude 5h', live.usage.fiveHour == null ? '—' : `${Math.round(live.usage.fiveHour * 100)}%`],
    ['Running', `${live.runs.live} run${live.runs.live === 1 ? '' : 's'}`],
    ['Node', live.node],
  ] : [];
  return (
    <div className="g-wide">
      <Header eyebrow="Guide" title={doc?.title ?? 'How Workstation works'} />
      {doc?.intro && <Md text={doc.intro} />}
      <div className="card" style={{ padding: '12px 18px', display: 'flex', flexWrap: 'wrap', gap: '10px 28px' }} aria-label="Health">
        {health.length === 0 && <span style={{ color: 'var(--t3)', fontSize: 13 }}>Loading live status…</span>}
        {health.map(([k, v, color]) => (
          <div key={k} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span className="label">{k}</span>
            <span className={k === 'Version' || k === 'Node' ? 'mono' : ''} style={{ fontSize: 13, color: color ?? 'var(--t1)' }}>{v}</span>
          </div>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(300px, 340px)', gap: 16, alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
          <SystemMap nodes={c.map.nodes} edges={c.map.edges} live={live} selected={sel} onSelect={(id) => { setSel(id); history.replaceState(null, '', guideHref('overview', id)); }} />
          <div style={{ fontSize: 12, color: 'var(--t3)' }}>Live — refreshes every few seconds. Click a part to see what it is, its code and guards.</div>
        </div>
        {node && (
          <aside className="card" style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12, position: 'sticky', top: 72 }} aria-label={node.label}>
            <div className="g-eyebrow">{node.sub}</div>
            <h2 className="g-h2">{node.label}</h2>
            {b && <span className="g-chip" style={{ alignSelf: 'flex-start', color: { ok: '#5BD49A', warn: '#F0B35A', danger: '#F59A9A', muted: 'var(--t3)', accent: '#AEB3FF' }[b.tone] }}>{b.text}</span>}
            <Md text={node.what} className="small" />
            {node.guards.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span className="label">Guards</span>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: '20px', color: 'var(--t2)', display: 'flex', flexDirection: 'column', gap: 3 }}>{node.guards.map((g) => <li key={g}>{g}</li>)}</ul>
              </div>
            )}
            {node.files.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span className="label">Code</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{node.files.map((f) => <button key={f} className="g-file" onClick={() => onFile(f)}>{f}</button>)}</div>
              </div>
            )}
            {node.guide && <a href={node.guide} style={{ fontSize: 13 }}>Read more in the Guide →</a>}
          </aside>
        )}
      </div>
      {doc && doc.items.length > 0 && (
        <div className="g-grid">
          {doc.items.map((it) => (
            <section key={it.id} id={`g-${it.id}`} className="card g-item">
              <h2 className="g-h3">{it.title}</h2>
              <Md text={it.body} className="small" />
            </section>
          ))}
        </div>
      )}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h2 className="g-h2">Flows</h2>
        <div className="g-grid">
          {c.flows.map((f) => (
            <a key={f.id} href={guideHref('flows', f.id)} className="card" style={{ padding: '14px 16px', textDecoration: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--t1)' }}>{f.name}</span>
              <span style={{ fontSize: 12.5, color: 'var(--t3)' }}>{f.sub} · {f.steps.length} steps</span>
            </a>
          ))}
        </div>
      </section>
      {live && live.lastErrors.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h2 className="g-h2">Recent run errors</h2>
          <div className="card" style={{ overflow: 'hidden' }}>
            <table className="g-table">
              <thead><tr><th>Run</th><th>Kind</th><th>Error</th><th>When</th></tr></thead>
              <tbody>{live.lastErrors.map((r) => (
                <tr key={r.id}><td className="mono" style={{ fontSize: 12 }}>#{r.id}</td><td>{r.kind}</td><td style={{ color: 'var(--t2)' }}>{(r.error ?? r.status).slice(0, 220)}</td><td style={{ color: 'var(--t3)', whiteSpace: 'nowrap' }}>{r.ended_at ? hhmm(r.ended_at) : ''}</td></tr>
              ))}</tbody>
            </table>
          </div>
          <span style={{ fontSize: 12, color: 'var(--t3)' }}>Search the error text above (press /) to find its troubleshooting entry.</span>
        </section>
      )}
    </div>
  );
}

function Flows({ c, item, sub, onFile }: { c: GuideContent; item?: string; sub?: string; onFile: (p: string) => void }) {
  const flow = c.flows.find((f) => f.id === item) ?? c.flows[0];
  const initial = Math.max(0, Math.min((Number(sub) || 1) - 1, flow.steps.length - 1));
  const [step, setStep] = useState(initial);
  useEffect(() => { setStep(initial); }, [flow.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const select = useCallback((i: number) => {
    const n = Math.max(0, Math.min(i, flow.steps.length - 1));
    setStep(n);
    history.replaceState(null, '', guideHref('flows', flow.id, n + 1));
  }, [flow]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (typing(e) || e.metaKey || e.ctrlKey || document.querySelector('[data-palette],.g-modal')) return;
      if (e.key === 'ArrowRight' || e.key === 'j') { e.preventDefault(); select(step + 1); }
      if (e.key === 'ArrowLeft' || e.key === 'k') { e.preventDefault(); select(step - 1); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [select, step]);
  return (
    <div className="g-wide">
      <Header eyebrow={`Guide · Flows · ${c.flows.indexOf(flow) + 1} of ${c.flows.length}`} title={flow.name} />
      <div className="g-tabs" role="tablist" aria-label="Flows">
        {c.flows.map((f) => (
          <a key={f.id} role="tab" aria-selected={f.id === flow.id} href={guideHref('flows', f.id)} className={`nav${f.id === flow.id ? ' active' : ''}`}
            style={{ width: 'auto', height: 28, fontSize: 12.5, textDecoration: 'none' }}>{f.name}</a>
        ))}
      </div>
      <div className="card" style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <Md text={flow.summary} />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          {flow.lanes.map((l) => (
            <span key={l} className="g-chip" title={c.lanes[l]?.what}><span className="dot" style={{ background: c.lanes[l]?.color }} />{c.lanes[l]?.name ?? l}</span>
          ))}
          <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--t3)' }}>— request · - - reply · <span style={{ color: '#F26B6B' }}>●</span> has failure modes</span>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.65fr) minmax(320px, 1fr)', gap: 16, alignItems: 'start' }}>
        <SequenceDiagram flow={flow} lanes={c.lanes} selected={step} onSelect={select} />
        <StepInspector flow={flow} lanes={c.lanes} i={step} onSelect={select} onFile={onFile} />
      </div>
    </div>
  );
}

interface StatesKind { section: string; title: string; file: string; json: string; lead: string; first: string; meta: (c: GuideContent) => GuideContent['states'] }
const ISSUE_STATES: StatesKind = { section: 'states', title: 'Issue states', file: 'server/states.ts', json: 'guide/states.json', first: 'ready', meta: (c) => c.states,
  lead: 'Every issue is in exactly one state. The diagram is generated at runtime from TRANSITIONS in server/states.ts — the same table the store enforces on every move — so it can\'t drift from the code. Click a state.' };

function States({ c: content, graph, item, onFile, kind = ISSUE_STATES }: { c: GuideContent; graph: StateGraph | null; item?: string; onFile: (p: string) => void; kind?: StatesKind }) {
  const c = { ...content, states: kind.meta(content) };
  const [sel, setSel] = useState<string | null>(item ?? kind.first);
  useEffect(() => { if (item) setSel(item); }, [item]);
  if (!graph) return <div className="g-wide" style={{ color: 'var(--t3)' }}>Loading…</div>;
  const m = sel ? c.states[sel] : null;
  const into = graph.transitions.filter((t) => t.to === sel).map((t) => t.from);
  const out = graph.transitions.filter((t) => t.from === sel).map((t) => t.to);
  const missing = graph.states.filter((s) => !c.states[s]);
  const stateChip = (s: string) => (
    <button key={s} className="g-chip" style={{ border: 0, cursor: 'pointer' }} onClick={() => { setSel(s); history.replaceState(null, '', guideHref(kind.section, s)); }}>
      <span className="dot" style={{ background: GROUP_COLOR[c.states[s]?.group ?? ''] }} />{c.states[s]?.label ?? s}
    </button>
  );
  return (
    <div className="g-wide">
      <Header eyebrow={`Guide · ${kind.title}`} title={kind.title} lead={kind.lead} />
      {missing.length > 0 && <div className="card" style={{ padding: 12, color: 'var(--warn)', fontSize: 13 }}>No Guide text yet for: {missing.join(', ')} (add it to {kind.json}).</div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(300px, 340px)', gap: 16, alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
          <StateDiagram graph={graph} meta={c.states} selected={sel} onSelect={(s) => { setSel(s); history.replaceState(null, '', guideHref(kind.section, s)); }} />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 12, color: 'var(--t3)' }}>
            {Object.entries(GROUP_COLOR).map(([g, col]) => <span key={g} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><span className="dot" style={{ background: col }} />{g}</span>)}
            <span>· dashed = back to an earlier state</span>
            <span style={{ color: '#5BD49A' }}>— leaving</span><span style={{ color: '#8E95FF' }}>— entering</span>
          </div>
        </div>
        {sel && m && (
          <aside className="card" style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 12, position: 'sticky', top: 72 }}>
            <div className="g-eyebrow">{m.group} · <span className="mono">{sel}</span></div>
            <h2 className="g-h2">{m.label}</h2>
            <Md text={m.meaning} className="small" />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span className="label">What the UI shows</span><Md text={m.ui} className="small" /></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span className="label">Can come from</span><div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{into.length ? into.map(stateChip) : <span style={{ fontSize: 13, color: 'var(--t3)' }}>— (start state)</span>}</div></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span className="label">Can move to</span><div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{out.map(stateChip)}</div></div>
            <button className="g-file" style={{ alignSelf: 'flex-start' }} onClick={() => onFile(kind.file)}>{kind.file}</button>
          </aside>
        )}
      </div>
      <div className="card" style={{ overflow: 'hidden' }}>
        <table className="g-table">
          <thead><tr><th>State</th><th>Group</th><th>Meaning</th><th>Moves to</th></tr></thead>
          <tbody>{graph.states.map((s) => (
            <tr key={s} className={s === sel ? 'hl' : ''} onClick={() => setSel(s)} style={{ cursor: 'pointer' }}>
              <td style={{ whiteSpace: 'nowrap' }}><span className="dot" style={{ background: GROUP_COLOR[c.states[s]?.group ?? ''], marginRight: 8 }} />{c.states[s]?.label ?? s} <span className="mono" style={{ fontSize: 11, color: 'var(--t3)' }}>{s}</span></td>
              <td style={{ color: 'var(--t2)', whiteSpace: 'nowrap' }}>{c.states[s]?.group}</td>
              <td style={{ color: 'var(--t2)' }}>{(c.states[s]?.meaning ?? '').split('. ')[0]}.</td>
              <td className="mono" style={{ fontSize: 11.5, color: 'var(--t3)' }}>{graph.transitions.filter((t) => t.from === s).map((t) => t.to).join(', ')}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

function ItemCard({ it, section, active, children }: { it: GuideDoc['items'][number]; section: string; active: boolean; children?: React.ReactNode }) {
  return (
    <section id={`g-${it.id}`} className={`card g-item${active ? ' hl' : ''}`}>
      <h2 className="g-h3">{it.title}<a className="g-anchor" href={guideHref(section, it.id)} aria-label={`Link to ${it.title}`}>#</a></h2>
      <Md text={it.body} className="small" />
      {children}
    </section>
  );
}

function DocSection({ c, section, item, onFile }: { c: GuideContent; section: SectionId; item?: string; onFile: (p: string) => void }) {
  // A section can span several files: the main file's title and intro, every file's items.
  const docs = c.docs.filter((d) => d.section === section).sort((x, y) => (x.intro ? 0 : 1) - (y.intro ? 0 : 1));
  const doc = docs.length ? { ...docs[0], items: docs.flatMap((d) => d.items) } : undefined;
  const meta = SECTIONS.find((s) => s.id === section)!;
  useScrollToItem(item, [doc]);
  if (!doc) return <div className="g-narrow" style={{ color: 'var(--t3)' }}>No content for {section} yet (guide/{section}.md).</div>;
  return (
    <div className="g-narrow">
      <Header eyebrow={`Guide · ${meta.title}`} title={doc.title} />
      {doc.intro && <Md text={doc.intro} />}
      {doc.items.map((it) => (
        <ItemCard key={it.id} it={it} section={section} active={item === it.id}>
          {(it.meta.keys ?? []).length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4 }}>
              <span className="label">Exact messages</span>
              {(it.meta.keys ?? []).map((k) => (
                <div key={k} style={{ display: 'flex', gap: 10, alignItems: 'baseline', fontSize: 12.5, lineHeight: '19px' }}>
                  <span className="mono" style={{ color: '#D6D8FF', flex: 1 }}>{c.messages[k]?.text ?? `(unknown message ${k})`}</span>
                  <span style={{ color: 'var(--t3)', fontSize: 11.5, flex: 'none', maxWidth: 220, textAlign: 'right' }}>{c.messages[k]?.where}</span>
                </div>
              ))}
            </div>
          )}
          {(it.meta.files ?? []).length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', paddingTop: 4 }}>
              <span className="label" style={{ marginRight: 4 }}>Code</span>
              {(it.meta.files ?? []).map((f) => <button key={f} className="g-file" onClick={() => onFile(f)}>{f}</button>)}
            </div>
          )}
        </ItemCard>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------

export function GuidePage({ parts }: { parts: string[] }) {
  const section = (SECTIONS.some((s) => s.id === parts[0]) ? parts[0] : 'overview') as SectionId;
  const item = parts[1] ? decodeURIComponent(parts[1]) : undefined;
  const sub = parts[2];
  const [c, setC] = useState<GuideContent | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [graph, setGraph] = useState<StateGraph | null>(null);
  const [live, setLive] = useState<Live | null>(null);
  const [file, setFile] = useState<string | null>(null);

  useEffect(() => {
    loadContent(true).then(setC, (e) => setErr((e as Error).message));
    api<StateGraph>('GET', '/api/guide/states').then(setGraph, () => {});
  }, []);
  useEffect(() => {
    if (section !== 'overview') return;
    const load = () => api<Live>('GET', '/api/guide/live').then(setLive, () => {});
    void load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [section]);

  const index = useMemo(() => (c ? buildIndex(c, { states: graph }) : []), [c, graph]);

  if (err) return <main style={{ padding: 40, color: '#F59A9A' }}>Couldn't load the Guide: {err}</main>;
  return (
    <div className="g-shell">
      <nav className="g-rail" aria-label="Guide sections">
        {SECTIONS.map((s) => (
          <div key={s.id} style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            <button className={`nav${section === s.id ? ' active' : ''}`} onClick={() => go(`/guide/${s.id}`)}>{s.title}</button>
            {s.id === 'flows' && section === 'flows' && c?.flows.map((f) => (
              <button key={f.id} className={`nav sub${(item ?? c.flows[0].id) === f.id ? ' active' : ''}`} onClick={() => go(`/guide/flows/${f.id}`)}>{f.name}</button>
            ))}
          </div>
        ))}
        <div className="g-rail-foot" style={{ marginTop: 'auto', padding: '12px 10px 0', fontSize: 11.5, lineHeight: '17px', color: 'var(--t3)' }}>
          Content lives in <span className="mono">guide/</span> in the repo; the states diagram is generated from code.
        </div>
      </nav>
      <main className="g-main">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, maxWidth: 1320, width: '100%', margin: '0 auto' }}>
          <GuideSearch index={index} />
          <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--t3)' }}><span className="kbd">/</span> search · <span className="kbd">⌘K</span> anywhere</span>
        </div>
        {!c ? <div style={{ color: 'var(--t3)' }}>Loading the Guide…</div> : (
          <>
            {section === 'overview' && <Overview c={c} live={live} item={item} onFile={setFile} />}
            {section === 'flows' && <Flows c={c} item={item} sub={sub} onFile={setFile} />}
            {section === 'states' && <States c={c} graph={graph} item={item} onFile={setFile} />}
            {section === 'troubleshooting' && <DocSection c={c} section={section} item={item} onFile={setFile} />}
          </>
        )}
      </main>
      {file && <SourceModal path={file} onClose={() => setFile(null)} />}
    </div>
  );
}
