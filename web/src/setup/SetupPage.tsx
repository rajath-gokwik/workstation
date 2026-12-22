// Setup (M3): what this Mac still needs, and your identity, team plugin and folders. Dry run by default: Run setup
// lists the changes; untick Dry run to make them.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { toast } from '../terminals/toast.ts';

interface Check { id: string; label: string; ok: boolean | null; detail: string }
interface Input { me: { name: string; jiraAccountId: string; slackUserId: string }; teamDir: string; workRoot: string; repoRoots: string[]; notesDir: string }
interface Change { what: string; blocked?: string }

const DOT = (ok: boolean | null) => (ok === true ? 'var(--ok)' : ok === false ? '#F26B6B' : 'var(--t3)');

function Field({ label, hint, value, onChange, mono }: { label: string; hint?: string; value: string; onChange: (v: string) => void; mono?: boolean }) {
  return (
    <label style={{ display: 'grid', gridTemplateColumns: '180px 1fr', alignItems: 'center', gap: 12 }}>
      <span style={{ fontSize: 13, color: 'var(--t2)' }}>{label}</span>
      <span className="field oc-input" title={hint}>
        <input className={mono ? 'mono' : undefined} value={value} placeholder={hint} spellCheck={false} autoComplete="off" onChange={(e) => onChange(e.target.value)} />
      </span>
    </label>
  );
}

export function SetupPage() {
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [input, setInput] = useState<Input | null>(null);
  const [dry, setDry] = useState(true);
  const [result, setResult] = useState<{ changes: Change[]; applied: boolean; dry: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ checks: Check[]; input: Input }>('GET', '/api/setup').then((r) => { setChecks(r.checks); setInput((cur) => cur ?? r.input); }, (e) => toast((e as Error).message, 'danger')), []);
  useEffect(() => { void load(); }, [load]);

  const run = async () => {
    if (!input) return;
    setBusy(true);
    try {
      const r = await api<{ changes: Change[]; applied: boolean }>('POST', '/api/setup', { input, dryRun: dry });
      setResult({ ...r, dry });
      if (r.applied) { setDry(true); await load(); }
    } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(false); }
  };
  const set = (f: (i: Input) => Input) => { setInput((i) => (i ? f(i) : i)); setResult(null); };
  const missing = checks?.filter((c) => c.ok === false).length ?? 0;

  return (
    <main style={{ maxWidth: 820, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '40px 40px 48px', display: 'flex', flexDirection: 'column', gap: 28 }}>
      <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <h2 style={{ margin: 0, fontSize: 28, lineHeight: '36px', fontWeight: 600, letterSpacing: '-.028em' }}>
          {checks == null ? 'Checking…' : missing ? `${missing} thing${missing === 1 ? '' : 's'} to fix` : 'Ready'}
        </h2>
        {checks && <div className="card" style={{ padding: '4px 0' }}>
          {checks.map((c) => (
            <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 14px', fontSize: 13 }}>
              <span className="dot" style={{ background: DOT(c.ok), flex: 'none' }} />
              <span style={{ width: 190, flex: 'none' }}>{c.label}</span>
              <span style={{ color: c.ok === false ? 'var(--t1)' : 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.detail}</span>
            </div>
          ))}
        </div>}
      </section>

      {input && <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 500, padding: '0 4px' }}>You and your team</span>
        <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Field label="Name" value={input.me.name} onChange={(v) => set((i) => ({ ...i, me: { ...i.me, name: v } }))} />
          <Field label="Jira account id" hint="Jira › Profile: the id in the URL" mono value={input.me.jiraAccountId} onChange={(v) => set((i) => ({ ...i, me: { ...i.me, jiraAccountId: v } }))} />
          <Field label="Slack member id" hint="Slack › Profile › ⋯ › Copy member ID" mono value={input.me.slackUserId} onChange={(v) => set((i) => ({ ...i, me: { ...i.me, slackUserId: v } }))} />
          <Field label="Team plugin folder" hint="~/workstation-teams/<team>" mono value={input.teamDir} onChange={(v) => set((i) => ({ ...i, teamDir: v }))} />
          <Field label="Repo folders" hint="comma-separated" mono value={input.repoRoots.join(', ')} onChange={(v) => set((i) => ({ ...i, repoRoots: v.split(',').map((x) => x.trim()).filter(Boolean) }))} />
          <Field label="Issue folders" mono value={input.workRoot} onChange={(v) => set((i) => ({ ...i, workRoot: v }))} />
          <Field label="Notes folder" mono value={input.notesDir} onChange={(v) => set((i) => ({ ...i, notesDir: v }))} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 6 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--t2)' }}>
              <input type="checkbox" checked={dry} onChange={(e) => { setDry(e.target.checked); setResult(null); }} /> Dry run
            </label>
            <button className="btn btn-primary" style={{ marginLeft: 'auto' }} disabled={busy} onClick={() => void run()}>{dry ? 'Preview changes' : 'Run setup'}</button>
          </div>
        </div>
      </section>}

      {result && <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 500, padding: '0 4px' }}>
          {result.applied ? 'Done. Restart Workstation for new folders to take effect.' : !result.changes.length ? 'Nothing to change.' : result.changes.some((c) => c.blocked) ? 'Blocked: fix these first' : result.dry ? 'Setup would make these changes' : 'Not applied'}
        </span>
        {result.changes.length > 0 && <div className="card" style={{ padding: '4px 0' }}>
          {result.changes.map((c) => (
            <div key={c.what} style={{ display: 'flex', gap: 10, padding: '7px 14px', fontSize: 13 }}>
              <span className="mono" style={{ color: c.blocked ? '#F26B6B' : 'var(--t1)' }}>{c.what}</span>
              {c.blocked && <span style={{ color: 'var(--t3)' }}>{c.blocked}</span>}
            </div>
          ))}
        </div>}
      </section>}
    </main>
  );
}
