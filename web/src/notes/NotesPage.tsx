// Notes: a list on the left (most recently edited first, search), a Markdown editor with live preview on the right.
// Plain .md files in one folder (server/notes.ts), autosaved; Send to session pastes the note into a session.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { registerPaletteSource } from '../palette/registry.ts';
import { Md } from '../render/render.tsx';
import { ListColumn, ListItem, SplitPage } from '../shell/ListColumn.tsx';
import { Modal } from '../terminals/Modal.tsx';
import { useTerminals } from '../terminals/store.ts';
import { sendTargets } from './targets.ts';
import { toast } from '../terminals/toast.ts';
import { age, go } from '../ui.tsx';

interface NoteMeta { name: string; title: string; updated_at: string; snippet: string }
const href = (name: string) => `#/notes/${encodeURIComponent(name)}`;

/** New note from anywhere (⌥⌘N, ⌘K): creates it and opens it. */
export async function newNote(): Promise<void> {
  try { const { name } = await api<{ name: string }>('POST', '/api/notes', { text: '' }); go(href(name).slice(1)); } catch (e) { toast((e as Error).message, 'danger'); }
}

/** Always mounted: ⌥⌘N and the ⌘K entry. (⌘⇧N is Chrome's own incognito shortcut: a page can't take it.) */
export function useNotesShortcut() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.metaKey && e.altKey && e.code === 'KeyN') { e.preventDefault(); void newNote(); } };
    window.addEventListener('keydown', onKey);
    const off = registerPaletteSource('notes', () => [
      { id: 'a:note', group: 'Actions', title: 'New note', sub: '⌥⌘N from any page', keywords: 'note capture write', run: () => void newNote() },
      { id: 'n:page', group: 'Actions', title: 'Open Notes', run: () => go('/notes') },
    ]);
    return () => { window.removeEventListener('keydown', onKey); off(); };
  }, []);
}

export function NotesPage({ name }: { name: string | null }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState<NoteMeta[] | null>(null);
  const [dir, setDir] = useState('');
  // A save that changed the title renames the file; the URL follows without reopening the editor.
  const [renamed, setRenamed] = useState<{ from: string; to: string } | null>(null);
  const active = renamed?.from === name ? renamed.to : name;
  const load = useCallback(() => api<{ notes: NoteMeta[]; dir: string }>('GET', `/api/notes?q=${encodeURIComponent(q)}`).then((r) => { setList(r.notes); setDir(r.dir); }, () => {}), [q]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { const f = () => void load(); window.addEventListener('focus', f); return () => window.removeEventListener('focus', f); }, [load]);

  const column = (
    <ListColumn label="Notes" add="New" onAdd={() => void newNote()} empty={q ? 'No note matches.' : 'No notes yet: ⌥⌘N from anywhere.'}
      groups={[{ label: 'Notes', items: [
        <input key="q" className="input" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} style={{ margin: '0 4px 6px', height: 30 }} aria-label="Search notes" />,
        ...(list ?? []).map((n) => <ListItem key={n.name} href={href(n.name)} active={n.name === active} meta={n.snippet || ' '} right={age(n.updated_at)} title={n.title} />),
      ] }]} />
  );
  return (
    <SplitPage list={column}>
      {name ? <Editor key={name} name={name} onSaved={load} onRenamed={(to) => setRenamed({ from: name, to })} dir={dir} />
        : <main className="oc-empty"><span>{list?.length ? 'Pick a note on the left.' : 'No notes yet: ⌥⌘N from anywhere.'}</span></main>}
    </SplitPage>
  );
}

function Editor({ name, onSaved, onRenamed, dir }: { name: string; onSaved: () => void; onRenamed: (to: string) => void; dir: string }) {
  const [text, setText] = useState<string | null>(null);
  const [state, setState] = useState<'saved' | 'saving' | 'unsaved'>('saved');
  const [err, setErr] = useState<string | null>(null);
  const [askDelete, setAskDelete] = useState(false);
  const remove = async () => {
    setAskDelete(false);
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    try { await api('DELETE', `/api/notes/${encodeURIComponent(cur.current)}`); onSaved(); go('/notes'); toast('Note deleted'); }
    catch (e) { toast((e as Error).message, 'danger'); }
  };
  const cur = useRef(name);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { api<{ text: string }>('GET', `/api/notes/${encodeURIComponent(name)}`).then((n) => setText(n.text), (e) => setErr((e as Error).message)); }, [name]);

  const save = useCallback(async (t: string) => {
    setState('saving');
    try {
      const r = await api<{ name: string }>('PUT', `/api/notes/${encodeURIComponent(cur.current)}`, { text: t });
      setState('saved');
      if (r.name !== cur.current) { cur.current = r.name; history.replaceState(null, '', href(r.name)); onRenamed(r.name); }
      onSaved();
    } catch (e) { setState('unsaved'); toast((e as Error).message, 'danger'); }
  }, [onSaved, onRenamed]);
  const edit = (t: string) => {
    setText(t); setState('unsaved');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(t), 700);
  };
  // Leaving the note with a pending save: save now.
  const latest = useRef<string | null>(null);
  latest.current = text;
  useEffect(() => () => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    void api('PUT', `/api/notes/${encodeURIComponent(cur.current)}`, { text: latest.current ?? '' }).catch((e) => toast((e as Error).message, 'danger'));
  }, []);
  // Edited in another editor meanwhile: back on this window with nothing unsaved, show the file as it is now.
  useEffect(() => {
    const f = () => { if (state === 'saved') void api<{ text: string }>('GET', `/api/notes/${encodeURIComponent(cur.current)}`).then((n) => setText(n.text), () => {}); };
    window.addEventListener('focus', f);
    return () => window.removeEventListener('focus', f);
  }, [state]);

  if (err) return <main style={{ padding: '40px 28px', color: 'var(--t3)', fontSize: 13 }}>{err}</main>;
  if (text == null) return <main style={{ padding: '40px 28px', color: 'var(--t3)', fontSize: 13 }}>Loading…</main>;
  return (
    <main style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, padding: '16px 20px 20px', gap: 12, boxSizing: 'border-box', height: 'calc(100vh - 52px)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 12, color: 'var(--t3)' }}>
        <span title={dir}>{state === 'saved' ? 'Saved' : state === 'saving' ? 'Saving…' : 'Unsaved'} · {cur.current}</span>
        <span style={{ marginLeft: 'auto' }}><SendMenu disabled={!text.trim()} onSend={async (id) => {
          if (timer.current) { clearTimeout(timer.current); timer.current = null; }
          if (state !== 'saved') await save(text);
          await api('POST', `/api/notes/${encodeURIComponent(cur.current)}/send`, { terminal: id });
        }} /></span>
        <button className="btn btn-ghost" style={{ height: 28 }} onClick={() => setAskDelete(true)}>Delete</button>
      </div>
      {askDelete && (
        <Modal title="Delete this note?" subtitle={`${cur.current} is removed from the notes folder (its git history keeps it).`} width={440} onClose={() => setAskDelete(false)}>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost" data-autofocus onClick={() => setAskDelete(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={() => void remove()}>Delete</button>
          </div>
        </Modal>
      )}
      <div style={{ flex: 1, minHeight: 0, display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 16 }}>
        <textarea className="input" value={text} onChange={(e) => edit(e.target.value)} onBlur={() => { if (timer.current) { clearTimeout(timer.current); timer.current = null; void save(text); } }}
          autoFocus spellCheck aria-label="Note (Markdown)" placeholder="# Title&#10;&#10;Markdown…"
          style={{ resize: 'none', height: '100%', boxSizing: 'border-box', padding: 14, fontFamily: 'var(--mono)', fontSize: 13, lineHeight: '20px' }} />
        <div className="card" style={{ overflowY: 'auto', padding: '6px 18px' }}><Md text={text || '*Empty note*'} /></div>
      </div>
    </main>
  );
}

function SendMenu({ disabled, onSend }: { disabled: boolean; onSend: (terminal: number) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const { terminals } = useTerminals();
  const targets = sendTargets(terminals ?? []);
  const send = async (id: number, label: string) => {
    setOpen(false);
    try { await onSend(id); toast(`Sent to ${label}`); }
    catch (e) { toast((e as Error).message, 'danger'); }
  };
  return (
    <span style={{ position: 'relative' }}>
      <button className="btn" style={{ height: 28 }} disabled={disabled} aria-expanded={open} onClick={() => setOpen((o) => !o)}>Send to session ▾</button>
      {open && (
        <div className="card" role="menu" style={{ position: 'absolute', right: 0, top: 32, zIndex: 30, width: 300, maxHeight: 320, overflowY: 'auto', padding: 4, background: 'var(--surface-2)' }}>
          {targets.length ? targets.map((t) => (
            <button key={t.id} role="menuitem" className="row" style={{ width: '100%', border: 0, background: 'none', textAlign: 'left', font: 'inherit', fontSize: 13 }} onClick={() => void send(t.id, t.name)}>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.pinned ? 'Maintainer' : t.name}</span>
              <span style={{ color: 'var(--t3)', fontSize: 12 }}>{t.status === 'stopped' ? 'stopped' : t.claude ?? ''}</span>
            </button>
          )) : <div style={{ padding: 10, fontSize: 13, color: 'var(--t3)' }}>No sessions.</div>}
        </div>
      )}
    </span>
  );
}
