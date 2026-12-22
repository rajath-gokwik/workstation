// One Claude Code session (an issue, a session, the Maintainer): the live terminal itself — the only copy of the
// conversation (Rajath: "what is the use of the non-terminal view"). Around it the console adds what a terminal can't:
// status, the gate card with the exact input when Claude waits for a keypress (Allow / Deny), and the session's PRs.
// Data: GET /api/sessions/:id, refreshed on `session` bus events and by polling while it works.
import { toast } from '../terminals/toast.ts';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { api, subscribe } from '../api.ts';
import { age } from '../ui.tsx';
import { DiffDialog } from './DiffDialog.tsx';
import { RouteStrip, type RouteStation } from './RouteStrip.tsx';
import { ContextMeter } from './SessionsNav.tsx';
import { prName, ReviewCard, type ReviewDraft } from './ReviewCard.tsx';
import './sessions.css';

const XTerm = lazy(() => import('../terminals/XTerm.tsx').then((m) => ({ default: m.XTerm })));

export interface Gate { tool: string; input: unknown; reason: string; decision: 'ask' | 'deny' | 'question'; at: string }
export type SessionStatus = 'working' | 'asking' | 'idle' | 'stopped' | 'exited' | 'starting';
export interface PrView {
  url: string; title: string | null; state: 'OPEN' | 'MERGED' | 'CLOSED' | null; draft: boolean;
  checks: { pass: number; fail: number; pending: number; base?: number }; review: string | null; checked_at: string | null; error: string | null;
  spot?: { station: number; note: string | null } | null;
  /** feature · release (carries it to prod) · others' (someone else's PR this session helped with). */
  role?: 'feature' | 'release' | 'others';
}
export interface Stage { at: string; tested: boolean; note: string | null; screenshots: string[]; needs_you: string | null; link: string | null }
export interface TestRun { state: 'running' | 'passed' | 'failed'; started_at: string; steps: { name: string; ok: boolean; note: string | null }[]; report: string | null; gif: string | null; screenshots: string[] }
export interface SessionData {
  prs: PrView[];
  test: TestRun | null;
  /** Review sessions: one draft per PR of the ticket (#98). */
  reviews: ReviewDraft[];
  pages: { url: string; title: string }[];
  jira_key: string | null;
  route?: RouteStation[];
  stages?: Record<string, Stage>;
  sent?: { at: string; what: string }[];
  terminal: { id: number; name: string; cwd: string; pinned: number; command: string; owner_type: string | null; tmux: string; attach: string; status: string; resumed_at: string | null; claude_session_id: string | null; last_line: string; context?: { tokens: number; window: number; freshAt: number } | null };
  status: SessionStatus; gate: Gate | null;
  /** Restart in progress: the session is writing its handoff before the fresh conversation starts. */
  fresh_starting?: boolean;
  /** Stopped: where it left off, from the saved conversation. */
  last?: { prompt: string | null; reply: string | null; at: string | null } | null;
}

/** A stopped session's last prompt and reply, so you can tell whether it's worth resuming without resuming it. */
function LastExchange({ last }: { last: NonNullable<SessionData['last']> }) {
  const box: CSSProperties = { textAlign: 'left', whiteSpace: 'pre-wrap', fontSize: 13, lineHeight: '20px', overflow: 'auto', margin: 0 };
  return (
    <div style={{ width: '100%', maxWidth: 820, display: 'flex', flexDirection: 'column', gap: 10 }}>
      {last.prompt && <div className="card" style={{ padding: '8px 12px' }}><div className="label" style={{ marginBottom: 4 }}>You</div><p style={{ ...box, maxHeight: 100, color: 'var(--t2)' }}>{last.prompt}</p></div>}
      {last.reply && <div className="card" style={{ padding: '8px 12px' }}><div className="label" style={{ marginBottom: 4 }}>Claude{last.at ? ` · ${age(last.at)} ago` : ''}</div><p style={{ ...box, maxHeight: 260 }}>{last.reply}</p></div>}
    </div>
  );
}

interface Question { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] }

/** A question dialog, answered here: one click per question; several questions send together (option numbers, then Submit). */
function QuestionCard({ questions, busy, onSend }: { questions: Question[]; busy: boolean; onSend: (picks: number[]) => void }) {
  const [picks, setPicks] = useState<number[]>([]);
  if (questions.some((q) => q.multiSelect)) return <strong style={{ fontSize: 13 }}>Claude is asking (several choices allowed): answer in the terminal below</strong>;
  const pick = (qi: number, n: number) => {
    const next = [...picks]; next[qi] = n; setPicks(next);
    if (questions.length === 1) onSend([n]);
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {questions.map((q, qi) => (
        <div key={qi} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <strong style={{ fontSize: 13 }}>{q.question}</strong>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {q.options.map((o, oi) => (
              <button key={oi} className={`btn${picks[qi] === oi + 1 ? ' btn-primary' : ''}`} disabled={busy} title={o.description} onClick={() => pick(qi, oi + 1)}>{o.label}</button>
            ))}
          </div>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {questions.length > 1 && <button className="btn btn-primary" disabled={busy || questions.some((_, i) => !picks[i])} onClick={() => onSend(picks)}>Send answers</button>}
        <span style={{ fontSize: 12, color: 'var(--t3)' }}>To type your own answer, use the terminal below</span>
      </div>
    </div>
  );
}

export const SESSION_LABEL: Record<SessionStatus, string> = {
  working: 'Working', asking: 'Waiting for your OK', idle: 'Waiting for you', stopped: 'Stopped — resumes when you send', exited: 'Claude exited — resumes when you send', starting: 'Starting…',
};
const DOT: Record<SessionStatus, string> = { working: 'var(--accent)', asking: '#F0B35A', idle: '#5BD49A', stopped: 'var(--t3)', exited: 'var(--t3)', starting: 'var(--accent)' };

const shortTool = (t: string) => t.replace(/^mcp__(claude_ai_|plugin_kwikscout_)?/, '').replace(/__/g, ' · ');
function gateText(g: Gate): string {
  const i = g.input as Record<string, unknown> | null;
  if (g.tool === 'Bash' && typeof i?.command === 'string') return `$ ${i.command}`;
  return JSON.stringify(i, null, 2);
}

const PR_STATE: Record<string, [string, string]> = { OPEN: ['Open', '#8E95FF'], MERGED: ['Merged', '#C58BFF'], CLOSED: ['Closed', 'var(--t3)'] };
const prLabel = (url: string) => { const m = /github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/.exec(url); return m ? `${m[1]}#${m[2]}` : url; };
export const checksLine = (c: PrView['checks']) => [c.pass ? `${c.pass} passed` : '', c.fail ? `${c.fail} failed` : '', c.pending ? `${c.pending} running` : '', c.base ? `${c.base} broken on base` : ''].filter(Boolean).join(' · ');

/** The session's PRs: state, checks and review (polled by the server); review happens on GitHub. Then its published pages (report_page). */
/** Open PRs as rows; merged/closed PRs and pages fold into one line when there are several (PM #26: 8 rows took 40% of the pane). */
const ROLE_ORDER = { feature: 0, release: 1, others: 2 } as const;

function PrStrip({ prs, pages }: { prs: PrView[]; pages: SessionData['pages'] }) {
  const [open, setOpen] = useState(false);
  // Folded: closed PRs and others' settled ones; this work's merged PRs stay in view (they say where it is).
  const settled = prs.filter((p) => p.state === 'CLOSED' || (p.state === 'MERGED' && p.role === 'others'));
  const fold = !open && settled.length > 3;
  const merged = settled.filter((p) => p.state === 'MERGED').length;
  const summary = [merged && `${merged} merged`, settled.length - merged && `${settled.length - merged} closed`, pages.length && `${pages.length} page${pages.length > 1 ? 's' : ''}`].filter(Boolean).join(' · ');
  return (
    <div className="ses-prs">
      {[...prs].sort((a, b) => ROLE_ORDER[a.role ?? 'feature'] - ROLE_ORDER[b.role ?? 'feature']).filter((p) => !fold || !settled.includes(p)).map((p) => {
        const [label, color] = p.state ? PR_STATE[p.state] : ['…', 'var(--t3)'];
        const checks = checksLine(p.checks);
        return (
          <div key={p.url} className="ses-pr">
            <span style={{ fontSize: 11, fontWeight: 600, color, width: 46, flex: 'none' }}>{p.draft ? 'Draft' : label}</span>
            {p.role && p.role !== 'feature' && <span style={{ fontSize: 11, color: 'var(--t3)', flex: 'none' }}>{p.role === 'release' ? 'release' : 'others’'}</span>}
            <a href={p.url} target="_blank" rel="noreferrer noopener" title={p.url} style={p.role === 'others' ? { color: 'var(--t3)' } : undefined}><span className="mono" style={{ color: 'var(--t3)', marginRight: 8 }}>{prLabel(p.url)}</span>{p.title ?? ''}</a>
            {p.error ? <span style={{ color: '#F59A9A' }} title={p.error}>can’t read</span>
              : !p.state ? <span style={{ color: 'var(--t3)', flex: 'none' }}>reading…</span>
              : <span style={{ color: p.checks.fail ? '#F59A9A' : p.checks.pending ? 'var(--t2)' : '#5BD49A', flex: 'none' }}>{checks || 'no checks'}</span>}
            {p.review && <span style={{ color: p.review === 'APPROVED' ? '#5BD49A' : p.review === 'CHANGES_REQUESTED' ? '#F0B35A' : 'var(--t3)', flex: 'none' }}>{p.review.toLowerCase().replace(/_/g, ' ')}</span>}
          </div>
        );
      })}
      {fold ? (
        <button className="ses-pr ses-pr-fold" onClick={() => setOpen(true)} aria-expanded={false}>
          <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--t3)', width: 46, flex: 'none' }}>More</span>
          <span style={{ color: 'var(--t2)' }}>{summary} ▸</span>
        </button>
      ) : pages.map((g) => (
        <div key={g.url} className="ses-pr">
          <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--t3)', width: 46, flex: 'none' }}>Page</span>
          <a href={g.url} target="_blank" rel="noreferrer noopener" title={g.url}>{g.title} ↗</a>
        </div>
      ))}
    </div>
  );
}

/** A step only you can do, as the session reported it (report_stage needs_you), with the page to open. */
function YourStep({ route, stages }: { route: RouteStation[]; stages: Record<string, Stage> }) {
  const at = Object.entries(stages).find(([, s]) => s.needs_you);
  if (!at) return null;
  const [name, s] = at;
  const link = s.link ?? route.find((r) => r.name === name)?.blockers?.find((b) => b.link)?.link ?? null;
  return (
    <div className="ses-yourstep" role="status">
      <strong>Your step · {name}</strong><span>{s.needs_you}</span>
      {link && <a href={link} target="_blank" rel="noreferrer noopener">Open ↗</a>}
    </div>
  );
}

/** Writes in your name that you approved (Slack, GitHub, Jira), newest last: who was told what. */
function SentLine({ sent }: { sent: { at: string; what: string }[] }) {
  const shown = [...sent].reverse();
  return (
    <div className="ses-sent">
      <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--t3)', width: 46, flex: 'none' }}>Sent</span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
        {shown.map((x) => <span key={x.at + x.what} title={x.what} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}><span style={{ color: 'var(--t3)' }}>{age(x.at)} ago · </span>{x.what}</span>)}
      </div>
    </div>
  );
}

/** The last Test run: one mark per step, and what to do with the result. */
function TestStrip({ test, jiraKey, busy, act, id }: { test: TestRun; jiraKey: string | null; busy: string | null; act: (what: string, fn: () => Promise<unknown>) => Promise<void>; id: number }) {
  const small: CSSProperties = { height: 22, fontSize: 11 };
  const open = (which: 'report' | 'gif') => act(which, () => api('POST', `/api/sessions/${id}/test/open`, { which }));
  return (
    <div className="ses-test">
      <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--t3)', width: 46, flex: 'none' }}>Test</span>
      {test.state === 'running' && !test.steps.length
        ? <span style={{ color: 'var(--t2)' }}>Running since {age(test.started_at)} ago…</span>
        : <span style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>{test.steps.map((s) => (
          <span key={s.name} title={s.note ?? undefined} style={{ color: s.ok ? '#5BD49A' : '#F59A9A' }}>{s.ok ? '✓' : '✗'} {s.name}</span>
        ))}</span>}
      <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
        {test.gif && <button className="btn btn-ghost" style={small} onClick={() => void open('gif')}>GIF</button>}
        {test.report && <button className="btn btn-ghost" style={small} onClick={() => void open('report')}>Report</button>}
        {jiraKey && test.screenshots.length > 0 && <button className="btn btn-ghost" style={small} disabled={!!busy} title={`Your click approves this one upload: the session attaches ${test.screenshots.length} screenshot(s) to ${jiraKey} and reads the ticket back`}
          onClick={() => void act('attach', () => api('POST', `/api/sessions/${id}/test/attach`))}>Attach to {jiraKey}</button>}
        {test.state !== 'running' && <button className="btn btn-ghost" style={small} disabled={!!busy} onClick={() => void act('test', () => api('POST', `/api/sessions/${id}/test`))}>Retest</button>}
      </span>
    </div>
  );
}

export function SessionView({ terminalId, emptyText = 'No session yet.', onStart, startLabel = 'Start', height, terminalApp = true }: {
  terminalId: number | null; emptyText?: string; onStart?: () => Promise<void>; startLabel?: string; height?: number | string;
  /** The session page has it in its ⋯ menu; the issue page has no menu, so it stays a button there. */
  terminalApp?: boolean;
}) {
  const [data, setData] = useState<SessionData | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [termKey, setTermKey] = useState(0);
  const [diffOpen, setDiffOpen] = useState(false);
  /** PRs and Sent open on demand: the terminal keeps the screen (21 Dec: the header took half of it). */
  const [panel, setPanel] = useState<'prs' | 'sent' | null>(null);
  const [prTab, setPrTab] = useState<string | null>(null);
  // Opens on the first PR still to post, not on one already posted (PM #25).
  const review = data?.reviews.find((d) => d.pr === prTab) ?? data?.reviews.find((d) => d.proposed && !d.posted) ?? data?.reviews.find((d) => !d.posted) ?? data?.reviews[0] ?? null;
  const [changed, setChanged] = useState<boolean | null>(null);
  // The tmux client ends when its session is killed — by Restart, or by the session itself. If a new session is
  // running under the same name (Restart, Resume elsewhere), reattach instead of leaving a frozen screen.
  const onConn = useCallback((c: string) => {
    if (c !== 'ended' || terminalId == null) return;
    let tries = 0;
    const check = () => {
      void api<{ status: string }>('GET', `/api/terminals/${terminalId}`).then((t) => {
        if (t.status !== 'stopped') setTermKey((k) => k + 1);
        else if (++tries < 4) setTimeout(check, 1000);
      }, () => {});
    };
    setTimeout(check, 600);
  }, [terminalId]);

  const load = useCallback(async () => {
    if (terminalId == null) { setData(null); return; }
    try { setData(await api<SessionData>('GET', `/api/sessions/${terminalId}`)); } catch { /* keep the last view */ }
  }, [terminalId]);

  useEffect(() => { setData(null); void load(); }, [load]);
  useEffect(() => subscribe((e) => {
    if (e.type === 'status' || ((e as { type: string; terminal?: number }).type === 'session' && (e as { terminal?: number }).terminal === terminalId)) void load();
  }), [load, terminalId]);
  const live = data?.status === 'working' || data?.status === 'starting' || data?.status === 'asking';
  useEffect(() => {
    if (terminalId == null) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, live ? 2000 : 8000);
    return () => clearInterval(t);
  }, [terminalId, live, load]);

  // Diff shows only once the check finds changes (it flashed while the check ran, 21 Dec): checked on open and after each turn.
  const turnDone = data?.status === 'idle' || data?.status === 'stopped';
  useEffect(() => {
    if (terminalId == null || !turnDone) return;
    let live = true;
    void api<{ repos: unknown[] }>('GET', `/api/sessions/${terminalId}/diff`).then((r) => { if (live) setChanged(r.repos.length > 0); }, () => {});
    return () => { live = false; };
  }, [terminalId, turnDone]);

  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    try { await fn(); await load(); } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(null); }
  };
  const resume = () => act('resume', () => api('POST', `/api/sessions/${terminalId}/resume`).then(() => setTermKey((k) => k + 1)));
  // Opening a stopped session resumes it, once per visit (the server holds it under memory pressure: Resume stays).
  const tried = useRef<number | null>(null);
  useEffect(() => {
    if (terminalId == null || data?.terminal.id !== terminalId || data.status !== 'stopped' || tried.current === terminalId) return;
    tried.current = terminalId;
    void api<{ result: string }>('POST', `/api/sessions/${terminalId}/resume`, { open: true }).then((r) => { if (r.result !== 'held') { setTermKey((k) => k + 1); void load(); } }, () => {});
  }, [terminalId, data, load]);

  if (terminalId == null) {
    return (
      <div className="ses-card ses-empty" style={{ minHeight: 120 }}>
        <span style={{ color: 'var(--t2)', fontSize: 14 }}>{emptyText}</span>
        {onStart && <button className="btn btn-primary" disabled={!!busy} onClick={() => act('start', () => onStart())}>{busy === 'start' ? 'Starting…' : startLabel}</button>}
      </div>
    );
  }
  const st: SessionStatus = data?.status ?? 'starting'; // shown only once data is in: before it, the bar says Loading… (PM #40)
  // What on this work's own open PRs needs you: failing checks or changes requested (the PRs chip turns amber).
  const ownOpen = (data?.prs ?? []).filter((p) => p.role !== 'others' && p.state === 'OPEN');
  const prsNeedYou = [ownOpen.some((p) => p.checks.fail) && 'CI failing', ownOpen.some((p) => p.review === 'CHANGES_REQUESTED') && 'changes asked'].filter(Boolean).join(' · ');
  const t = data?.terminal;
  const small: CSSProperties = { height: 26, fontSize: 12 };
  return (
    <div className="ses-card" style={height ? { height } : undefined}>
      <div className="ses-bar">
        {data ? <span className={`ses-dot${st === 'working' ? ' pulse' : ''}`} style={{ background: DOT[st] }} /> : <span className="ses-dot" style={{ background: 'var(--line-strong)' }} />}
        <span style={{ fontSize: 13, color: 'var(--t2)' }}>{data ? SESSION_LABEL[st] : 'Loading…'}</span>
        {t?.resumed_at && <span style={{ fontSize: 12, color: 'var(--t3)' }}>· resumed {age(t.resumed_at)} ago</span>}
        {t?.context && <><span style={{ color: 'var(--line-strong)' }}>·</span><ContextMeter c={t.context} /></>}
        {data && !data.reviews.length && (data.route ?? []).length > 1 && <><span style={{ color: 'var(--line-strong)', marginLeft: 4 }}>·</span>
          <RouteStrip route={data.route ?? []} prs={data.prs} stages={data.stages ?? {}} gate={st === 'asking' ? data.gate : null}
            openShots={(stage) => void act('shots', () => api('POST', `/api/sessions/${terminalId}/stage/open`, { stage }))} /></>}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
          {data && !data.reviews.length && data.prs.length > 0 && <button className={`ses-chip${prsNeedYou ? ' warn' : ''}`} aria-expanded={panel === 'prs'} onClick={() => setPanel(panel === 'prs' ? null : 'prs')}>{data.prs.length} PR{data.prs.length > 1 ? 's' : ''}{prsNeedYou ? ` · ${prsNeedYou}` : ''} ▾</button>}
          {data && !data.reviews.length && data.pages.length === 1 && <a className="ses-chip" href={data.pages[0].url} target="_blank" rel="noreferrer noopener" title={data.pages[0].title}>Page ↗</a>}
          {!!data?.sent?.length && <button className="ses-chip" aria-expanded={panel === 'sent'} onClick={() => setPanel(panel === 'sent' ? null : 'sent')}>Sent {data.sent.length} ▾</button>}
          {st === 'exited' && <button className="btn btn-primary" style={small} disabled={!!busy} onClick={resume}>{busy === 'resume' ? 'Resuming…' : 'Resume'}</button>}
          {changed && <button className="btn btn-ghost" style={small} title="What this session changed and hasn't pushed, side by side" onClick={() => setDiffOpen(true)}>Diff</button>}
          {data && !data.test && !data.reviews.length && data.terminal.command !== 'shell' && data.prs.some((p) => p.state === 'OPEN' && p.role !== 'others') && st !== 'stopped' && <button className="btn" style={small} disabled={!!busy} title="Runs the team's test recipe end to end; your click approves its one /deploy comment" onClick={() => act('test', () => api('POST', `/api/sessions/${terminalId}/test`))}>{busy === 'test' ? 'Starting…' : 'Test'}</button>}
          {terminalApp && st !== 'stopped' && <button className="btn btn-ghost" style={small} disabled={!!busy} title="Open this session in Terminal.app (tmux attach)" onClick={() => act('open', () => api('POST', `/api/terminals/${terminalId}/open`))}>Terminal.app</button>}
        </span>
      </div>

      {diffOpen && <DiffDialog terminalId={terminalId} onClose={() => setDiffOpen(false)} />}
      {data?.fresh_starting && <div className="ses-gate" role="status" style={{ fontSize: 13 }}>Writing a handoff, then a fresh conversation starts and reads it…</div>}

      {data?.test && <TestStrip test={data.test} jiraKey={data.jira_key} busy={busy} act={act} id={terminalId} />}
      {data && !data.reviews.length && <YourStep route={data.route ?? []} stages={data.stages ?? {}} />}
      {panel === 'prs' && data && !data.reviews.length && <PrStrip prs={data.prs} pages={data.pages.length > 1 ? data.pages : []} />}
      {panel === 'sent' && !!data?.sent?.length && <SentLine sent={data.sent} />}

      {st === 'asking' && data?.gate?.decision === 'question' && (
        <div className="ses-gate" role="alert">
          <QuestionCard key={data.gate.at} questions={((data.gate.input as { questions?: Question[] } | null)?.questions ?? [])} busy={!!busy}
            onSend={(picks) => act('choose', () => api('POST', `/api/sessions/${terminalId}/choose`, { picks }))} />
        </div>
      )}
      {st === 'asking' && data?.gate?.decision !== 'question' && (
        <div className="ses-gate" role="alert">
          <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13 }}>{data?.gate ? `Claude wants to run ${shortTool(data.gate.tool)}` : 'Claude is asking: answer in the terminal below'}</strong>
            {data?.gate?.reason && <span style={{ fontSize: 12, color: 'var(--t3)' }}>{data.gate.reason}</span>}
          </div>
          {data?.gate && <pre className="ses-gate-input">{gateText(data.gate)}</pre>}
          {data?.gate && <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-primary" disabled={!!busy} onClick={() => act('allow', () => api('POST', `/api/sessions/${terminalId}/answer`, { allow: true }))}>Allow</button>
            <button className="btn" disabled={!!busy} onClick={() => act('deny', () => api('POST', `/api/sessions/${terminalId}/answer`, { allow: false }))}>Deny</button>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--t3)', alignSelf: 'center' }}>Same as pressing 1 / Esc in the terminal below</span>
          </div>}
        </div>
      )}

      <div className={review ? 'ses-split' : 'ses-split ses-split-one'}>
        {review && <ReviewCard key={review.pr} id={terminalId} review={review} pr={data!.prs.find((p) => p.url === review.pr) ?? null} pages={data!.pages} jiraKey={data!.jira_key} onPosted={() => void load()}
          tabs={data!.reviews.length > 1 ? <div className="ses-review-tabs" role="tablist">{data!.reviews.map((d) => (
            <button key={d.pr} role="tab" aria-selected={d === review} aria-label={`${prName(d.pr)}: ${d.posted ? 'posted' : d.proposed ? 'to post' : 'reviewing'}`} className={d === review ? 'on' : ''} onClick={() => setPrTab(d.pr)}>
              <i className={d.posted ? 'posted' : d.proposed ? 'ready' : ''} title={d.posted ? 'Posted' : d.proposed ? 'To post' : 'Reviewing'} />{prName(d.pr)}
            </button>))}</div> : null} />}
        <div className="ses-term">
          {st === 'stopped'
            ? <div className="ses-empty">
                {data?.last && <LastExchange last={data.last} />}
                <span style={{ color: 'var(--t2)' }}>The session isn’t running. Its conversation is saved.</span><button className="btn btn-primary" disabled={!!busy} onClick={resume}>Resume</button></div>
            : <Suspense fallback={null}><XTerm key={termKey} id={terminalId} onConn={onConn} /></Suspense>}
        </div>
      </div>
    </div>
  );
}
