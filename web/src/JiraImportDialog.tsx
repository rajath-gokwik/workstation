// Add one Jira ticket as an issue (10 Dec: off oncall he doesn't refresh everything, but still brings in a ticket).
// POST /api/issues/import-jira reads its summary from Jira, adds it and starts its session; a known ticket just opens.
import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { Modal } from './terminals/Modal.tsx';
import { toast } from './terminals/toast.ts';
import { go } from './ui.tsx';

/** Opens the Add Jira ticket dialog from anywhere (Issues page, Refresh ▾, ⌘K). */
export const openAddJira = (): void => { window.dispatchEvent(new Event('oc:add-jira')); };

/** Always mounted (App): the dialog, when opened. */
export function JiraImport() {
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const on = () => setOpen(true);
    window.addEventListener('oc:add-jira', on);
    return () => window.removeEventListener('oc:add-jira', on);
  }, []);
  if (!open) return null;
  const add = async () => {
    if (!key.trim() || busy) return;
    setBusy(true);
    try {
      const r = await api<{ id: number; added: boolean }>('POST', '/api/issues/import-jira', { key });
      toast(r.added ? 'Added — its session is starting' : 'Already here');
      setOpen(false); setKey('');
      go(`/issues/${r.id}`);
    } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(false); }
  };
  return (
    <Modal title="Add a Jira ticket" width={480} onClose={() => setOpen(false)} subtitle="It becomes an issue and its session starts on it, like a ticket the watcher found.">
      <div style={{ display: 'flex', gap: 8 }}>
        <input data-autofocus className="input" style={{ flex: 1, height: 36 }} value={key} disabled={busy} autoComplete="off" placeholder="CHECKOUT-12345 or its link"
          onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void add(); }} />
        <button className="btn btn-primary" style={{ height: 36 }} disabled={busy || !key.trim()} onClick={() => void add()}>{busy ? 'Reading Jira…' : 'Add'}</button>
      </div>
    </Modal>
  );
}
