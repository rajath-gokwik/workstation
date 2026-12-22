// The session's unpushed and uncommitted changes, side by side, one tab per repo: Rajath reads them here before
// he allows a push. Data: GET /api/sessions/:id/diff.
import { useEffect, useMemo, useState, type MouseEvent } from 'react';
import { html } from 'diff2html';
import { ColorSchemeType } from 'diff2html/lib/types';
import 'diff2html/bundles/css/diff2html.min.css';
import { api } from '../api.ts';
import { Modal } from '../terminals/Modal.tsx';

interface RepoDiff { repo: string; branch: string; base: string; commits: number; diff: string; truncated: boolean }

const short = (p: string) => p.split('/').slice(-1)[0];

/** diff2html's file list links to #d2h-… anchors; the console routes on the hash, so scroll instead. */
function jump(e: MouseEvent<HTMLDivElement>) {
  const a = (e.target as HTMLElement).closest('a');
  const id = a?.getAttribute('href')?.match(/^#(d2h-[\w-]+)$/)?.[1];
  if (!id) return;
  e.preventDefault();
  document.getElementById(id)?.scrollIntoView({ block: 'start' });
}

export function DiffDialog({ terminalId, onClose }: { terminalId: number; onClose: () => void }) {
  const [repos, setRepos] = useState<RepoDiff[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState(0);
  useEffect(() => {
    api<{ repos: RepoDiff[] }>('GET', `/api/sessions/${terminalId}/diff`).then((r) => setRepos(r.repos), (e) => setError((e as Error).message));
  }, [terminalId]);
  const r = repos?.[sel];
  const body = useMemo(() => (r ? html(r.diff, { outputFormat: 'side-by-side', drawFileList: true, matching: 'lines', colorScheme: ColorSchemeType.DARK }) : ''), [r]);
  const subtitle = r ? `${r.branch} vs ${r.base} · ${r.commits} commit${r.commits === 1 ? '' : 's'} ahead, plus anything uncommitted${r.truncated ? ' · cut at 2 MB' : ''}` : undefined;
  return (
    <Modal title="Changes" subtitle={subtitle} onClose={onClose} width={1500}>
      {error && <div style={{ color: '#F59A9A', fontSize: 13 }}>{error}</div>}
      {!repos && !error && <div style={{ color: 'var(--t3)', fontSize: 13 }}>Reading the repos…</div>}
      {repos && !repos.length && <div style={{ color: 'var(--t2)', fontSize: 13 }}>No changes: every repo this session touched matches its base branch.</div>}
      {repos && repos.length > 1 && (
        <div style={{ display: 'flex', gap: 6 }}>
          {repos.map((x, i) => <button key={x.repo} className={i === sel ? 'btn btn-primary' : 'btn'} style={{ height: 26, fontSize: 12 }} title={x.repo} onClick={() => setSel(i)}>{short(x.repo)}</button>)}
        </div>
      )}
      {r && <div className="ses-diff" onClick={jump} dangerouslySetInnerHTML={{ __html: body }} />}
    </Modal>
  );
}
