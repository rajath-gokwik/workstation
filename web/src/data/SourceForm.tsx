// Add / edit a data source (mockup: "Add a data source"). The password goes to the Keychain on save and is never
// shown again; on edit an empty password field keeps the saved one.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import { cliCommand } from '../../../server/data/cli.ts';
import { parseCredentials, type PastedFields } from '../../../server/data/paste.ts';
import { go } from '../ui.tsx';
import { DEFAULT_PORT, ENV_LABEL, ENV_TONE, LockIcon, SOURCE_TYPES, TYPE_LABEL, fmtMs, type Env, type SourceDetail, type SourceInput, type SourceType, type SourceView } from './shared.tsx';

interface Form {
  name: string; type: SourceType; env: Env; host: string; port: string; db: string; user: string; password: string;
  ssh_host: string; ssh_user: string; sshPort: string; tls: boolean | null; catalog: string; schema: string; authSource: string; srv: boolean;
  trustSelfSigned: boolean; caPath: string;
}

const EMPTY: Form = { name: '', type: 'postgres', env: 'sandbox', host: '', port: '', db: '', user: '', password: '', ssh_host: '', ssh_user: '', sshPort: '', tls: null, catalog: '', schema: '', authSource: '', srv: false, trustSelfSigned: false, caPath: '' };

const fromView = (s: SourceView): Form => ({
  name: s.name, type: s.type, env: s.env, host: s.host ?? '', port: s.port != null ? String(s.port) : '', db: s.db ?? '', user: s.user ?? '', password: '',
  ssh_host: s.ssh_host ?? '', ssh_user: s.ssh_user ?? '', sshPort: s.options.sshPort ? String(s.options.sshPort) : '', tls: s.options.tls ?? null,
  catalog: s.options.catalog ?? '', schema: s.options.schema ?? '', authSource: s.options.authSource ?? '', srv: !!s.options.srv,
  trustSelfSigned: !!s.options.trustSelfSigned, caPath: s.options.caPath ?? '',
});

function toBody(f: Form): SourceInput & { password?: string } {
  const opt = <T,>(v: T | '' | null) => (v === '' || v === null ? undefined : v);
  return {
    name: f.name, type: f.type, env: f.env, host: f.host || null, port: f.port ? Number(f.port) : null, db: f.db || null, user: f.user || null,
    ssh_host: f.ssh_host || null, ssh_user: f.ssh_user || null,
    options: { tls: opt(f.tls) as boolean | undefined, sshPort: f.sshPort ? Number(f.sshPort) : undefined, catalog: opt(f.catalog), schema: opt(f.schema), authSource: opt(f.authSource), srv: f.type === 'mongodb' ? f.srv : undefined,
      trustSelfSigned: f.trustSelfSigned && f.env !== 'prod' ? true : undefined, caPath: opt(f.caPath) },
    ...(f.password ? { password: f.password } : {}),
  };
}

/** Pasted fields onto the form: only what was found changes; the name defaults to "db @ host". */
function applyPaste(x: Form, p: PastedFields): Form {
  const n: Form = { ...x, type: p.type ?? x.type };
  if (p.type && p.type !== x.type && n.port === String(DEFAULT_PORT[x.type] ?? '')) n.port = '';
  for (const k of ['host', 'db', 'user', 'password', 'ssh_host', 'ssh_user', 'catalog', 'schema', 'authSource', 'caPath'] as const) if (p[k] !== undefined) n[k] = p[k]!;
  if (p.port !== undefined) n.port = String(p.port);
  if (p.sshPort !== undefined) n.sshPort = String(p.sshPort);
  if (p.tls !== undefined) n.tls = p.tls;
  if (p.srv !== undefined) n.srv = p.srv;
  if (!n.name.trim()) {
    const host = /^[\d.:]+$/.test(n.host) ? n.host : n.host.split('.')[0];
    n.name = n.type === 'sqlite' ? (n.db.split('/').pop() ?? '') : [n.db, host].filter(Boolean).join(' @ ');
  }
  return n;
}

const PLACEHOLDER: Record<SourceType, { host: string; db: string; user: string }> = {
  postgres: { host: 'db.sandbox.internal', db: 'checkout', user: 'readonly_user' },
  mysql: { host: 'mysql.sandbox.internal', db: 'checkout', user: 'readonly_user' },
  redis: { host: 'redis.sandbox.internal', db: '0', user: 'default (optional)' },
  clickhouse: { host: 'clickhouse.internal', db: 'default', user: 'readonly' },
  mongodb: { host: 'mongo.sandbox.internal', db: 'checkout', user: 'readonly_user' },
  trino: { host: 'trino.internal', db: '', user: 'your.name' },
  sqlite: { host: '', db: '/Users/you/data/test.db', user: '' },
};

function Field({ label, hint, children, wide }: { label: string; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6, gridColumn: wide ? '1 / -1' : undefined, minWidth: 0 }}>
      <span className="label">{label}</span>
      {children}
      {hint !== undefined && <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--t3)', minHeight: 16 }}>{hint}</span>}
    </label>
  );
}

function Input(p: { value: string; onChange: (v: string) => void; placeholder?: string; type?: string; autoFocus?: boolean; mono?: boolean; inputMode?: 'numeric' }) {
  return (
    <span className="field" style={{ display: 'flex', alignItems: 'center', height: 38, padding: '0 12px', background: '#060608' }}>
      <input type={p.type ?? 'text'} value={p.value} onChange={(e) => p.onChange(e.target.value)} placeholder={p.placeholder} autoFocus={p.autoFocus} inputMode={p.inputMode}
        autoComplete={p.type === 'password' ? 'new-password' : 'off'} spellCheck={false}
        style={{ flex: 1, minWidth: 0, background: 'transparent', border: 0, outline: 'none', color: 'var(--t1)', fontFamily: p.mono ? 'var(--mono)' : 'var(--sans)', fontSize: p.mono ? 13 : 14 }} />
    </span>
  );
}

function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { v: T; label: string; tone?: [string, string] }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {options.map((o) => {
        const on = o.v === value;
        return (
          <button key={o.v} type="button" role="radio" aria-checked={on} onClick={() => onChange(o.v)}
            style={{ height: 32, padding: '0 14px', borderRadius: 8, cursor: 'pointer', fontSize: 13, border: `1px solid ${on ? (o.tone ? o.tone[1] + '66' : '#4B50A0') : 'var(--line-strong)'}`, background: on ? (o.tone ? o.tone[0] : 'var(--accent-soft)') : 'transparent', color: on ? (o.tone ? o.tone[1] : '#D6D8FF') : 'var(--t2)' }}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function SourceForm({ editRef, onTitle }: { editRef: string | null; onTitle: (t: string) => void }) {
  const [f, setF] = useState<Form>(EMPTY);
  const [existing, setExisting] = useState<SourceDetail | null>(null);
  const [test, setTest] = useState<{ state: 'idle' | 'testing' | 'ok' | 'fail'; text: string }>({ state: 'idle', text: 'Test before saving' });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [paste, setPaste] = useState('');
  const [pasted, setPasted] = useState<{ found: string[]; notes: string[] } | null>(null);

  useEffect(() => {
    onTitle(editRef ? 'Edit data source' : 'New data source');
    if (!editRef) return;
    api<SourceDetail>('GET', `/api/data/sources/${editRef}`).then((s) => {
      setExisting(s);
      setF(fromView(s));
      onTitle(`Edit ${s.name}`);
      setShowAdvanced(!!(s.options.trustSelfSigned || s.options.caPath || s.options.sshPort || s.options.catalog || s.options.schema || s.options.authSource || s.options.srv || s.options.tls != null));
    }, (e) => setErr(e.message));
  }, [editRef, onTitle]);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setF((x) => ({ ...x, [k]: v })); setTest({ state: 'idle', text: 'Test before saving' }); setErr(null); };
  const isSqlite = f.type === 'sqlite';
  const ph = PLACEHOLDER[f.type];
  const cli = useMemo(() => cliCommand(toBody(f)), [f]);
  const tlsDefault = f.type === 'redis' ? false : f.env !== 'local'; // server/data/tls.ts defaultTls

  const runTest = async (form: Form = f) => {
    setTest({ state: 'testing', text: 'Connecting…' });
    try {
      const r = await api<{ ok: boolean; ms: number; note: string | null; error: string | null }>('POST', '/api/data/test', { ...toBody(form), id: existing ? Number(existing.ref) : undefined });
      setTest(r.ok ? { state: 'ok', text: `Connected in ${fmtMs(r.ms)}${r.note ? ` · ${r.note}` : ''}` } : { state: 'fail', text: r.error ?? 'Could not connect' });
    } catch (e) { setTest({ state: 'fail', text: (e as Error).message }); }
  };

  // Parsed here in the browser; the text is cleared once used so the password only lives in its own field.
  const fillFromPaste = (text: string) => {
    const r = parseCredentials(text, f.type);
    if (!r.found.length) { setPasted({ found: [], notes: ["Couldn't find connection details in that. Try a URL, a psql command or host / user / password lines."] }); return; }
    const next = applyPaste(f, r.fields);
    setF(next);
    setErr(null);
    setPaste('');
    setPasted({ found: r.found, notes: r.notes });
    const p = r.fields;
    if (p.sshPort || p.caPath || p.authSource || p.catalog || p.schema || p.srv || p.tls !== undefined) setShowAdvanced(true);
    if (next.type === 'sqlite' ? next.db : next.host) void runTest(next);
    else setTest({ state: 'idle', text: 'Test before saving' });
  };
  const looksProd = f.env !== 'prod' && /(^|[^a-z])prod/i.test(`${f.host} ${f.name} ${f.db}`);

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      const s = existing
        ? await api<SourceView>('PUT', `/api/data/sources/${existing.ref}`, toBody(f))
        : await api<SourceView>('POST', '/api/data/sources', toBody(f));
      go(`/data/${s.ref}`);
    } catch (e) { setErr((e as Error).message); } finally { setSaving(false); }
  };

  const remove = async () => {
    if (!existing) return;
    if (!confirm(`Delete "${existing.name}"? Its conversations and query history go too, and the password is removed from your Keychain.`)) return;
    try { await api('DELETE', `/api/data/sources/${existing.ref}`); go('/data'); } catch (e) { setErr((e as Error).message); }
  };

  const forgetPassword = async () => {
    if (!existing || !confirm('Remove the saved password from your Keychain?')) return;
    try { const s = await api<SourceDetail>('PUT', `/api/data/sources/${existing.ref}`, { ...toBody(f), clearPassword: true }); setExisting({ ...existing, ...s }); } catch (e) { setErr((e as Error).message); }
  };

  const testColor = test.state === 'ok' ? '#5BD49A' : test.state === 'fail' ? '#F59A9A' : 'var(--t3)';

  return (
    <main style={{ maxWidth: 720, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '44px 40px 48px', display: 'flex', flexDirection: 'column', gap: 24 }}>
      <header style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <h2 style={{ margin: 0, fontSize: 26, lineHeight: '32px', fontWeight: 600, letterSpacing: '-.018em' }}>{existing ? `Edit ${existing.name}` : 'Add a data source'}</h2>
        <p style={{ margin: 0, fontSize: 15, lineHeight: '25px', color: 'var(--prose)' }}>
          {isSqlite ? 'A SQLite file on this Mac — handy for testing. Nothing leaves your machine.'
            : "Add it once. The password goes into your macOS Keychain — it's never saved in a file and never shown to Claude."}
        </p>
      </header>

      <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }} style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 20 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="label">Type</span>
          <Segmented label="Type" value={f.type} onChange={(t) => setF((x) => ({ ...x, type: t, port: x.port && x.port !== String(DEFAULT_PORT[x.type] ?? '') ? x.port : '' }))}
            options={SOURCE_TYPES.map((t) => ({ v: t, label: TYPE_LABEL[t] }))} />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="label">Paste credentials</span>
          <textarea value={paste} onChange={(e) => { setPaste(e.target.value); setPasted(null); }} rows={3} spellCheck={false} autoComplete="off" aria-label="Paste credentials"
            onPaste={(e) => { const t = e.clipboardData.getData('text'); if (t.trim()) { e.preventDefault(); fillFromPaste(t); } }}
            placeholder={'postgres://user:pass@host:5432/db  ·  psql -h host -U user -d db  ·  Host: … / User: … / Password: …'}
            className="field mono" style={{ resize: 'vertical', minHeight: 64, padding: '10px 12px', background: '#060608', color: 'var(--t1)', fontSize: 12, lineHeight: '18px', border: '1px solid var(--line-strong)', borderRadius: 8, outline: 'none' }} />
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            {paste.trim() && <button type="button" className="btn" onClick={() => fillFromPaste(paste)}>Fill in &amp; test</button>}
            <span style={{ fontSize: 12, lineHeight: '16px', color: pasted && !pasted.found.length ? '#F59A9A' : 'var(--t3)', flex: '1 1 240px' }}>
              {pasted?.found.length ? `Filled in: ${pasted.found.join(', ')}. Check the fields below and pick the environment.`
                : pasted ? pasted.notes[0]
                : 'Paste a URL, a psql / mysql / redis-cli / mongosh command, key: value lines, env vars or JSON. Read here in the browser; Claude never sees it.'}
            </span>
          </div>
          {pasted?.found.length ? pasted.notes.map((n) => <span key={n} style={{ fontSize: 12, lineHeight: '16px', color: '#E8C37A' }}>{n}</span>) : null}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="label">Environment</span>
          <Segmented label="Environment" value={f.env} onChange={(v) => { set('env', v); if (v === 'prod') set('trustSelfSigned', false); }}
            options={(['prod', 'sandbox', 'local'] as Env[]).map((e) => ({ v: e, label: ENV_LABEL[e], tone: ENV_TONE[e] }))} />
          {looksProd && <span style={{ fontSize: 12, lineHeight: '16px', color: '#E8C37A' }}>This looks like a prod database. Pick Prod so it stays read-only.</span>}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 16 }}>
          <Field label="Name" hint="How it shows in the sidebar"><Input value={f.name} onChange={(v) => set('name', v)} placeholder={isSqlite ? 'Local test DB' : 'Sandbox core DB'} autoFocus={!editRef} /></Field>
          {isSqlite ? (
            <Field label="File path" hint="Absolute path; ~ works" wide><Input value={f.db} onChange={(v) => set('db', v)} placeholder={ph.db} mono /></Field>
          ) : (
            <>
              <Field label="Host" hint="Or a localhost tunnel"><Input value={f.host} onChange={(v) => set('host', v)} placeholder={ph.host} /></Field>
              <Field label="Port" hint=""><Input value={f.port} onChange={(v) => set('port', v.replace(/\D/g, ''))} placeholder={String(DEFAULT_PORT[f.type] ?? '')} inputMode="numeric" /></Field>
              <Field label={f.type === 'redis' ? 'Database number' : f.type === 'trino' ? 'Database (unused)' : 'Database'} hint={f.type === 'trino' ? 'Set catalog / schema below' : ''}>
                <Input value={f.db} onChange={(v) => set('db', v)} placeholder={ph.db} />
              </Field>
              <Field label="User" hint="A read-only user is best"><Input value={f.user} onChange={(v) => set('user', v)} placeholder={ph.user} /></Field>
              <Field label={f.type === 'redis' ? 'Password / token' : 'Password'} hint={existing?.has_secret
                ? <>Saved in Keychain — leave blank to keep · <button type="button" onClick={forgetPassword} style={{ border: 0, padding: 0, background: 'none', color: 'var(--t2)', fontSize: 12, cursor: 'pointer', textDecoration: 'underline' }}>remove</button></>
                : 'Saved to macOS Keychain'}>
                <Input type="password" value={f.password} onChange={(v) => set('password', v)} placeholder={existing?.has_secret ? '•••••••• (saved)' : '••••••••'} />
              </Field>
              <Field label="SSH tunnel" hint="Bastion host (optional) · uses your ~/.ssh keys"><Input value={f.ssh_host} onChange={(v) => set('ssh_host', v)} placeholder="bastion.gokwik.internal" /></Field>
              {f.ssh_host && <Field label="SSH user" hint="Defaults to your ~/.ssh/config"><Input value={f.ssh_user} onChange={(v) => set('ssh_user', v)} placeholder="ec2-user" /></Field>}
            </>
          )}
        </div>

        {!isSqlite && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <button type="button" className="btn-ghost" onClick={() => setShowAdvanced(!showAdvanced)} aria-expanded={showAdvanced}
              style={{ alignSelf: 'flex-start', border: 0, background: 'none', padding: 0, color: 'var(--t3)', fontSize: 12, cursor: 'pointer' }}>
              {showAdvanced ? '▾' : '▸'} Connection options
            </button>
            {showAdvanced && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16 }}>
                <Field label="TLS" hint={`Default: ${tlsDefault ? 'on' : 'off'} for ${ENV_LABEL[f.env].toLowerCase()}`}>
                  <Segmented label="TLS" value={f.tls == null ? 'default' : f.tls ? 'on' : 'off'} onChange={(v) => set('tls', v === 'default' ? null : v === 'on')}
                    options={[{ v: 'default', label: 'Default' }, { v: 'on', label: 'On' }, { v: 'off', label: 'Off' }]} />
                </Field>
                {(f.tls ?? tlsDefault) && <>
                  <Field label="CA certificate (PEM file)" hint="Optional; added to the system roots and Workstation's CA bundle">
                    <Input value={f.caPath} onChange={(v) => set('caPath', v)} placeholder="~/certs/db-ca.pem" mono />
                  </Field>
                  <Field label="Certificate check" hint={f.env === 'prod' ? 'Prod always verifies certificates' : 'Only for sandbox / local servers with self-signed certificates'}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, height: 38, fontSize: 13, color: f.env === 'prod' ? 'var(--t3)' : 'var(--t2)', cursor: f.env === 'prod' ? 'default' : 'pointer' }}>
                      <input type="checkbox" checked={f.trustSelfSigned && f.env !== 'prod'} disabled={f.env === 'prod'} onChange={(e) => set('trustSelfSigned', e.target.checked)} />
                      Trust self-signed certificate
                    </label>
                  </Field>
                </>}
                {f.ssh_host && <Field label="SSH port" hint=""><Input value={f.sshPort} onChange={(v) => set('sshPort', v.replace(/\D/g, ''))} placeholder="22" inputMode="numeric" /></Field>}
                {f.type === 'trino' && <>
                  <Field label="Catalog" hint=""><Input value={f.catalog} onChange={(v) => set('catalog', v)} placeholder="hive" /></Field>
                  <Field label="Schema" hint=""><Input value={f.schema} onChange={(v) => set('schema', v)} placeholder="default" /></Field>
                </>}
                {f.type === 'mongodb' && <>
                  <Field label="Auth database" hint=""><Input value={f.authSource} onChange={(v) => set('authSource', v)} placeholder="admin" /></Field>
                  <Field label="SRV lookup" hint="mongodb+srv:// (no tunnel)">
                    <Segmented label="SRV" value={f.srv ? 'on' : 'off'} onChange={(v) => set('srv', v === 'on')} options={[{ v: 'off', label: 'Off' }, { v: 'on', label: 'On' }]} />
                  </Field>
                </>}
              </div>
            )}
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <span className="label">Access</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span style={{ height: 30, padding: '0 12px', borderRadius: 8, display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, background: 'var(--selected)', boxShadow: 'inset 0 0 0 1px var(--line-strong)' }}>
              <LockIcon />
              {f.env === 'prod' ? 'Read-only' : 'Read · writes confirmed one by one'}
            </span>
            <span style={{ fontSize: 13, color: 'var(--t3)' }}>Prod sources are always read-only. Sandbox can allow writes, confirmed one query at a time.</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="label">Equivalent CLI command</span>
          <pre className="mono" style={{ margin: 0, padding: '12px 14px', borderRadius: 8, background: '#060608', border: '1px solid var(--line)', fontSize: 12, lineHeight: '20px', color: '#D6D8FF', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{existing?.cli && !f.password && JSON.stringify(toBody(f)) === JSON.stringify(toBody(fromView(existing))) ? existing.cli : cli}</pre>
        </div>

        {err && <div role="alert" style={{ fontSize: 13, color: '#F59A9A' }}>{err}</div>}

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', borderTop: '1px solid var(--line)', paddingTop: 18 }}>
          <button type="button" onClick={() => void runTest()} className="btn" disabled={test.state === 'testing'}>{test.state === 'ok' ? 'Tested' : test.state === 'testing' ? 'Testing…' : 'Test connection'}</button>
          <span role="status" style={{ fontSize: 13, color: testColor, flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>{test.text}</span>
          {existing && <button type="button" className="btn btn-ghost" onClick={remove} style={{ color: '#F59A9A' }}>Delete</button>}
          <button type="button" className="btn btn-ghost" onClick={() => (existing ? go(`/data/${existing.ref}`) : history.back())}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Saving…' : existing ? 'Save changes' : 'Save source'}</button>
        </div>
      </form>
    </main>
  );
}
