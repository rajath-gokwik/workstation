import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { teamUi } from '../team.ts';
import { api } from '../api.ts';
import { go } from '../ui.tsx';
import { Field, Modal } from '../terminals/Modal.tsx';
import { refreshTerminals, type CommandKind, type Folder, type TerminalView } from '../terminals/store.ts';

const COMMANDS: { kind: CommandKind; title: string; note: string }[] = [
  { kind: 'claude-bypass', title: 'Claude (bypass)', note: 'claude --dangerously-skip-permissions — your cds' },
  { kind: 'claude', title: 'Claude', note: 'claude — asks before edits and commands' },
  { kind: 'shell', title: 'Shell', note: 'your login shell' },
];

const GROUP_LABEL: Record<Folder['group'], string> = { recent: 'Used before', repo: 'Recent repos', home: 'Home' };

export function NewSessionDialog({ onClose }: { onClose: () => void }) {
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [name, setName] = useState('');
  const [cwd, setCwd] = useState('');
  const [command, setCommand] = useState<CommandKind>('claude-bypass');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(-1);
  const navigated = useRef(false); // the new terminal takes focus, not the + button

  useEffect(() => {
    api<{ folders: Folder[] }>('GET', '/api/terminals/options').then((o) => {
      setFolders(o.folders);
      setCwd((c) => c || o.folders[0]?.label || '~');
    }, (e) => setError((e as Error).message));
  }, []);

  // Filter as you type a path; picking one fills the box.
  const shown = useMemo(() => {
    if (!folders) return [];
    const q = cwd.trim().toLowerCase();
    const exact = folders.some((f) => f.label.toLowerCase() === q);
    const hits = folders.filter((f) => f.label.toLowerCase().includes(q));
    return !q || exact || !hits.length ? folders : hits; // no match: keep the list (the typed path is used as is)
  }, [folders, cwd]);

  const nameFromFolder = (label: string) => label.split('/').filter(Boolean).pop()?.replace(/^~$/, 'home') ?? '';
  const pick = (f: Folder) => { setCwd(f.label); setCursor(-1); if (!name.trim()) setName(nameFromFolder(f.label)); };

  const submit = async () => {
    if (busy) return;
    const key = (/\b[A-Za-z][A-Za-z0-9]+-\d+\b/.exec(description) ?? [])[0]?.toUpperCase();
    const n = name.trim() || key || nameFromFolder(cwd.trim());
    if (!n) { setError('Give it a name.'); return; }
    setBusy(true);
    setError(null);
    try {
      const t = await api<TerminalView>('POST', '/api/sessions', { name: n, cwd: cwd.trim(), command, description: description.trim() || null });
      await refreshTerminals();
      navigated.current = true;
      (document.activeElement as HTMLElement | null)?.blur();
      onClose();
      go(`/sessions/${t.id}`);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };

  const onFolderKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setCursor((c) => Math.min(c + 1, shown.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setCursor((c) => Math.max(c - 1, -1)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (cursor >= 0 && shown[cursor]) pick(shown[cursor]); else void submit(); }
  };

  let lastGroup: Folder['group'] | null = null;
  return (
    <Modal title="New session" subtitle="Real Claude Code (or a shell) in tmux on your Mac — full tools, resumes after restarts. Actions in your name wait for one keypress." onClose={onClose} keepFocus={navigated}>
      <Field label="Name" htmlFor="nt-name" hint="Shows in the sidebar. The tmux session is oc-<name>.">
        <span className="field oc-input">
          <input id="nt-name" data-autofocus value={name} maxLength={60} placeholder="e.g. BXGY side cart (or leave empty)" autoComplete="off"
            onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }} />
        </span>
      </Field>

      <Field label="Folder" htmlFor="nt-cwd">
        <span className="field oc-input">
          <input id="nt-cwd" className="mono" value={cwd} placeholder="~/path/to/repo" autoComplete="off" spellCheck={false}
            role="combobox" aria-expanded="true" aria-controls="nt-folders" aria-activedescendant={cursor >= 0 ? `nt-f-${cursor}` : undefined}
            onChange={(e) => { setCwd(e.target.value); setCursor(-1); }} onKeyDown={onFolderKey} />
        </span>
        <div id="nt-folders" role="listbox" aria-label="Folders" className="oc-folders">
          {!folders && <div style={{ padding: '6px 10px', fontSize: 12, color: 'var(--t3)' }}>Loading folders…</div>}
          
          {shown.map((f, i) => {
            const head = f.group !== lastGroup ? GROUP_LABEL[f.group] : null;
            lastGroup = f.group;
            return (
              <div key={f.path}>
                {head && <div className="label" style={{ padding: i ? '8px 10px 4px' : '4px 10px 4px', fontSize: 11 }}>{head}</div>}
                <button type="button" id={`nt-f-${i}`} role="option" aria-selected={cwd.trim() === f.label} tabIndex={-1}
                  className={'oc-folder' + (i === cursor ? ' cursor' : '')} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(f)}>
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" style={{ flex: 'none', color: 'var(--t3)' }}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.label}</span>
                </button>
              </div>
            );
          })}
        </div>
      </Field>

      <Field label="What to do (optional)" htmlFor="nt-desc" hint={command === 'shell' ? 'Shells take no description.' : description.trim() ? `Claude starts on this with the ${teamUi.devSkill} workflow; PRs it opens show up on the page and in your browser. A Jira key here is read first.` : 'Leave empty for a plain Claude session. A Jira link/key or a description starts the work right away.'}>
        <span className="field oc-input" style={{ height: 'auto' }}>
          <textarea id="nt-desc" value={description} rows={3} maxLength={20000} disabled={command === 'shell'} placeholder={`e.g. ${teamUi.project || "PROJ"}-123 — or fix the side-cart guard and add a test`}
            style={{ width: '100%', resize: 'vertical', background: 'transparent', border: 0, color: 'var(--t1)', font: 'inherit', fontSize: 13, outline: 'none', padding: '6px 0' }}
            onChange={(e) => setDescription(e.target.value)} />
        </span>
      </Field>

      <Field label="Command" hint={COMMANDS.find((c) => c.kind === command)?.note}>
        <div role="radiogroup" aria-label="Command" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {COMMANDS.map((c) => (
            <button key={c.kind} type="button" role="radio" aria-checked={command === c.kind} className="oc-choice" onClick={() => setCommand(c.kind)}>{c.title}</button>
          ))}
        </div>
      </Field>

      {error && <div role="alert" style={{ fontSize: 13, lineHeight: '20px', color: '#F59A9A' }}>{error}</div>}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', borderTop: '1px solid var(--line)', paddingTop: 18 }}>
        <span style={{ fontSize: 12, color: 'var(--t3)' }}><span className="kbd">↵</span> start</span>
        <button className="btn btn-ghost" style={{ marginLeft: 'auto' }} onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>{busy ? 'Starting…' : 'Start session'}</button>
      </div>
    </Modal>
  );
}
