import { useEffect, useState } from 'react';
import { fileText } from './api.ts';
import { PAGE_SANDBOX, sandboxedPage } from './htmlView.ts';
import { Modal } from './terminals/Modal.tsx';

/** View an issue folder's .html file in place (#/issues → Files → View). */
export function HtmlViewer({ path, name, onClose }: { path: string; name: string; onClose: () => void }) {
  const [doc, setDoc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fileText(path).then((t) => setDoc(sandboxedPage(t)), (e) => setError((e as Error).message));
  }, [path]);
  return (
    <Modal title={name} subtitle="Runs here with no network: fonts or charts loaded from the web won't show. Links open in a new tab." onClose={onClose} width={1500}>
      {error && <div style={{ color: '#F59A9A', fontSize: 13 }}>{error}</div>}
      {doc !== null && <iframe title={name} sandbox={PAGE_SANDBOX} srcDoc={doc} style={{ width: '100%', height: '72vh', border: '1px solid var(--line)', borderRadius: 8, background: '#fff' }} />}
    </Modal>
  );
}
