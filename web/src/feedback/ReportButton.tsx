import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { Field, Modal } from '../terminals/Modal.tsx';
import { go } from '../ui.tsx';
import { consoleErrors, installConsoleCapture } from './consoleCapture.ts';
import { notifyFeedbackChanged } from './store.ts';
import { toast } from '../terminals/toast.ts';
import '../terminals/terminals.css';

/** Same as the server's NOTE_MAX: longer notes are cut, and the server says so. */
const NOTE_MAX = 20_000;

installConsoleCapture(); // from the first import, so errors before the first report are kept

/** Opens the report dialog from anywhere (e.g. the ⌘K palette). */
export const openReport = () => window.dispatchEvent(new CustomEvent('oc:report'));

const ENTITY: Record<string, string> = { issues: 'issue', terminals: 'terminal', feedback: 'feedback item' };
function about(route: string): string | null {
  const m = /^#\/([a-z-]+)\/(\d+)/.exec(route);
  return m ? `${ENTITY[m[1]] ?? m[1]} ${m[2]}` : null;
}

/** Floating "Report a problem" (bottom-right, every page) and its dialog. After Report the dialog just closes and
 *  the button itself says "Reported as #N" for a few seconds (click it to open the item) — no second popup. */
export function ReportButton() {
  const [open, setOpen] = useState(false);
  const [filed, setFiled] = useState<number | null>(null);
  useEffect(() => {
    const on = () => setOpen(true);
    window.addEventListener('oc:report', on);
    return () => window.removeEventListener('oc:report', on);
  }, []);
  useEffect(() => {
    if (filed == null) return;
    const t = setTimeout(() => setFiled(null), 4000);
    return () => clearTimeout(t);
  }, [filed]);
  const onFiled = (id: number, notice: string | null) => {
    setOpen(false);
    setFiled(id);
    if (notice) toast(notice);
  };
  return (
    <>
      {filed != null
        ? <button className="oc-report" role="status" style={{ opacity: 1, color: 'var(--ok)' }} onClick={() => { setFiled(null); go(`/feedback/${filed}`); }}
            title="Saved with its context. Send it to the Maintainer terminal from Feedback when you want it fixed.">
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l5 5 9-10" /></svg>
            Reported as #{filed}
          </button>
        : <button className="oc-report" onClick={() => setOpen(true)} title="Report a problem with Workstation">
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 21V4h11l-1.5 4L15 12H4" /></svg>
            Report a problem
          </button>}
      {open && <ReportDialog onClose={() => setOpen(false)} onFiled={onFiled} />}
    </>
  );
}

function ReportDialog({ onClose, onFiled }: { onClose: () => void; onFiled: (id: number, notice: string | null) => void }) {
  const [route] = useState(() => location.hash || '#/');
  const [errs] = useState(consoleErrors);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy || !note.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ id: number; notice?: string }>('POST', '/api/feedback', { note, route, console_errors: errs });
      void notifyFeedbackChanged();
      onFiled(r.id, r.notice ?? null);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };

  const ab = about(route);
  const attached = [
    <>this page <span className="mono" style={{ fontSize: 12 }}>{route}</span>{ab ? ` (${ab})` : ''}</>,
    <>the last 200 server log lines</>, <>recent runs</>,
    <>{errs.length ? `${errs.length} browser console error${errs.length === 1 ? '' : 's'}` : 'browser console errors (none so far)'}</>,
    <>the app version</>,
  ];
  return (
    <Modal title="Report a problem" width={540} onClose={onClose} subtitle="One line is enough — the context is attached for you. Shift+↵ for a new line; markdown is kept. Phones, emails and tokens are redacted.">
      <Field label="What went wrong?" htmlFor="fb-note">
        <div className="field">
          <textarea id="fb-note" data-autofocus value={note} maxLength={NOTE_MAX} rows={Math.min(12, Math.max(2, note.split('\n').length))} placeholder="e.g. Approve did nothing on this issue"
            onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit(); } }}
            style={{ display: 'block', width: '100%', boxSizing: 'border-box', background: 'transparent', border: 0, outline: 'none', padding: '8px 12px', color: 'var(--t1)', fontFamily: 'var(--sans)', fontSize: 14, lineHeight: '22px', resize: 'vertical' }} />
        </div>
      </Field>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span className="label">Attached automatically</span>
        <ul style={{ margin: 0, padding: '0 0 0 18px', fontSize: 13, lineHeight: '21px', color: 'var(--t2)' }}>
          {attached.map((a, i) => <li key={i}>{a}</li>)}
        </ul>
      </div>
      {error && <div role="alert" style={{ fontSize: 13, color: '#F59A9A' }}>{error}</div>}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', borderTop: '1px solid var(--line)', paddingTop: 18 }}>
        <span style={{ fontSize: 12, color: 'var(--t3)' }}><span className="kbd">↵</span> report</span>
        <button className="btn btn-ghost" style={{ marginLeft: 'auto' }} onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !note.trim()} onClick={() => void submit()}>{busy ? 'Reporting…' : 'Report'}</button>
      </div>
    </Modal>
  );
}
