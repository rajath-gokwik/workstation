// ⌘K command palette: fuzzy over actions, issues, guide topics and anything registered by other features.
import { api } from '../api.ts';
import { toast } from '../terminals/toast.ts';
import { go } from '../ui.tsx';
import { Md } from '../render/render.tsx';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { rank } from './fuzzy.ts';
import { GROUP_ORDER, paletteItems, type PaletteItem } from './registry.ts';

function Highlight({ text, positions }: { text: string; positions: number[] }) {
  if (!positions.length) return <>{text}</>;
  const set = new Set(positions);
  return <>{[...text].map((ch, i) => (set.has(i) ? <mark key={i} style={{ background: 'transparent', color: 'var(--t1)', fontWeight: 600 }}>{ch}</mark> : <Fragment key={i}>{ch}</Fragment>))}</>;
}

export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const items = useMemo(() => (open ? paletteItems() : []), [open]);
  // Ask / Remember answer in the palette itself (server/ask.ts).
  const [answer, setAnswer] = useState<{ q: string; text: string | null } | null>(null);
  const remember = /^\s*remember\b/i.test(q);
  const asked: PaletteItem[] = q.trim().length < 3 ? [] : remember
    ? [{ id: 'x:remember', group: 'Actions', title: `Remember: ${q.replace(/^\s*remember( that)?[:,]?\s*/i, '')}`, sub: 'added to your rules or skill now; Undo on the Atlas page', run: () => {} }]
    : [{ id: 'x:ask', group: 'Actions', title: `Ask: ${q}`, sub: 'answered from your issues and sessions', run: () => {} }];

  const results = useMemo(() => {
    const r = rank(items, q, 60);
    if (q.trim()) {
      // Keep each group together, groups ordered by their best match.
      const first = new Map<string, number>();
      r.forEach((x, i) => { if (!first.has(x.group)) first.set(x.group, i); });
      return [...r].sort((a, b) => first.get(a.group)! - first.get(b.group)!);
    }
    // Empty query: actions first, then a few of each group.
    const per = new Map<string, number>();
    return r.filter((x) => { const n = (per.get(x.group) ?? 0) + 1; per.set(x.group, n); return x.group === 'Actions' || n <= 4; })
      .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
  }, [items, q]);

  useEffect(() => { if (open) { setQ(''); setSel(0); setAnswer(null); setTimeout(() => input.current?.focus(), 0); } }, [open]);
  useEffect(() => { setSel(0); setAnswer(null); }, [q]);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [sel]);

  if (!open) return null;
  // A question (ends with ? or 4+ words) puts Ask first; otherwise it comes after the matches.
  const question = /\?\s*$/.test(q) || q.trim().split(/\s+/).length >= 4;
  const shown = remember ? asked : question ? [...asked, ...results] : [...results, ...asked];
  const run = async (it: PaletteItem | undefined) => {
    if (!it) return;
    if (it.id === 'x:ask' || it.id === 'x:remember') {
      setAnswer({ q, text: null });
      try {
        if (it.id === 'x:ask') setAnswer({ q, text: (await api<{ answer: string }>('POST', '/api/ask', { q })).answer });
        else { await api('POST', '/api/remember', { text: q }); onClose(); toast('Remembered: Undo on the Atlas page'); go('/knowledge'); }
      } catch (e) { setAnswer(null); toast((e as Error).message, 'danger'); }
      return;
    }
    onClose();
    try { await it.run(); } catch (e) { toast((e as Error).message, 'danger'); }
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); setSel((s) => Math.min(s + 1, shown.length - 1)); }
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); void run(shown[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
  };

  let lastGroup = '';
  return (
    <div data-palette role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(5,5,7,.6)', backdropFilter: 'blur(3px)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: '12vh' }}>
      <div role="dialog" aria-modal="true" aria-label="Command palette" className="card" style={{ width: 'min(640px, calc(100vw - 32px))', overflow: 'hidden', boxShadow: '0 24px 80px -20px rgba(0,0,0,.9), inset 0 1px 0 rgba(255,255,255,.04)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '0 16px', height: 52, borderBottom: '1px solid var(--line)' }}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--t3)" strokeWidth="1.8" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
          <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder="A command, an issue, a question, or “remember …”"
            aria-label="Search commands" role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={shown[sel] ? `pi-${sel}` : undefined}
            style={{ flex: 1, height: 50, background: 'transparent', border: 0, outline: 'none', color: 'var(--t1)', fontSize: 15, fontFamily: 'var(--sans)' }} />
          <span className="kbd">esc</span>
        </div>
        <div ref={list} id="palette-list" role="listbox" style={{ maxHeight: '56vh', overflow: 'auto', padding: 6 }}>
          {answer && <div className="pal-answer">{answer.text == null ? 'Asking…' : <Md text={answer.text} />}</div>}
          {shown.length === 0 && <div style={{ padding: '18px 12px', fontSize: 13, color: 'var(--t3)' }}>Nothing matches “{q}”.</div>}
          {!answer && shown.map((r, i) => {
            const head = r.group !== lastGroup ? r.group : null;
            lastGroup = r.group;
            return (
              <Fragment key={r.id}>
                {head && <div style={{ padding: '10px 10px 4px', fontSize: 11, fontWeight: 500, color: 'var(--t3)' }}>{head}</div>}
                <div id={`pi-${i}`} role="option" aria-selected={i === sel} onMouseMove={() => setSel(i)} onClick={() => void run(r)}
                  style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 10px', borderRadius: 8, cursor: 'pointer', background: i === sel ? 'var(--selected)' : 'transparent' }}>
                  <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                    <span style={{ fontSize: 14, lineHeight: '20px', color: i === sel ? 'var(--t1)' : 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {'match' in r ? <Highlight text={r.title} positions={(r as { match: { positions: number[] } }).match.positions} /> : r.title}
                    </span>
                    {r.sub && <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.sub}</span>}
                  </span>
                  {r.hint && <span className="kbd" style={{ flex: 'none' }}>{r.hint}</span>}
                </div>
              </Fragment>
            );
          })}
        </div>
        <div style={{ display: 'flex', gap: 14, padding: '8px 14px', borderTop: '1px solid var(--line)', fontSize: 12, color: 'var(--t3)' }}>
          <span><span className="kbd">↑</span> <span className="kbd">↓</span> move</span>
          <span><span className="kbd">↵</span> open</span>
          <span style={{ marginLeft: 'auto' }}><span className="kbd">⌘K</span> toggle</span>
        </div>
      </div>
    </div>
  );
}
