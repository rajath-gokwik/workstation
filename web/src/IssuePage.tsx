// One issue or incident (DESIGN.md). Top to bottom, the order Rajath needs mid-incident:
//   header   — source key (opens Jira / the Slack thread), state, KwikScout stage, title by the naming rule, actions
//   answer   — the conclusion (≤ 3 lines), then every reply card in the incident (Approve all when there are several)
//   incident — the other items of the same event and where each stands
//   below    — posted reply, wrap-up, details (chart/evidence/steps, folded), files, the live terminal, posting log
// A member's page is its incident's page.
import { toast } from './terminals/toast.ts';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { IssueTrail } from './IssueTrail.tsx';
import { IncidentCluster } from './IncidentCluster.tsx';
import { api, openFile, subscribe } from './api.ts';
import type { Approval, IssueDetail, KwikStage, Member, Planned, Result } from './types.ts';
import { actionNote, approvalFailure, signalLabel, wrapupLine } from './display.ts';
import { age, Chart, Chip, chipFor, go, hhmm, SOURCE_LABEL } from './ui.tsx';
import { SessionView } from './sessions/SessionView.tsx';
import { HtmlViewer } from './HtmlViewer.tsx';

/** Jira mentions ([~Name]) shown as @Name; the text that gets posted is unchanged. */
function withMentions(text: string): ReactNode[] {
  return text.split(/(\[~[^\]\n]{1,60}\])/).map((part, i) => (/^\[~.+\]$/.test(part) ? <span key={i} className="mention">@{part.slice(2, -1)}</span> : part));
}

const VERDICT: Record<string, string> = { not_an_issue: 'Not an issue', bug: 'Bug', needs_info: 'Needs info', not_ours: 'Not ours', needs_human: 'Needs a human' };
const httpsUrl = (u: string | null) => (u && /^https:\/\//.test(u) ? u : null);

/** The source identity as a link: CHECKOUT-30595 ↗ opens Jira, FIRE 21:03 ↗ opens the Slack thread. */
export function KeyLink({ k, url, big }: { k: string; url: string | null; big?: boolean }) {
  const href = httpsUrl(url);
  const style = { fontSize: big ? 13 : 12, height: big ? 26 : 22, padding: '0 9px', borderRadius: 6, display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' as const, flex: 'none' as const };
  if (!href) return <span className="mono key-chip" style={style}>{k}</span>;
  return <a className="mono key-chip" href={href} target="_blank" rel="noreferrer noopener" title={`Open ${k} in ${href.includes('slack.com') ? 'Slack' : href.includes('github.com') ? 'GitHub' : 'Jira'}`} style={{ ...style, textDecoration: 'none' }}>{k} <span aria-hidden="true">↗</span></a>;
}

/** KwikScout stage from the session's own kwik-ops calls. */
export function KwikChip({ k }: { k: KwikStage | null | undefined }) {
  if (!k) return null;
  const text = k.stage === 'none' ? 'KwikScout: not recorded' : `${k.label ?? 'INV'} · ${k.stage === 'graded' ? `graded${k.grade ? ` ${k.grade}` : ''}` : k.stage === 'recorded' ? `recorded${k.verdict ? ` ${k.verdict.toLowerCase().replace(/_/g, ' ')}` : ''}` : 'reserved'}`;
  const tone = k.stage === 'graded' ? 'ok' : k.stage === 'none' ? 'grey' : 'accent';
  return <span title="KwikScout investigation record for this incident (reserve → record → grade)"><Chip label={text} tone={tone} /></span>;
}

interface CardItem { id: number; key: string; title: string; url: string | null; state: string; state_note: string | null; planned: Planned | null; draft: Result['draft']; draft_text: string | null; inv_version: number }

/** One reply to post: where it goes, the exact text, Approve / Edit / Copy. Files can ride along on a Jira reply. */
function ReplyCard({ item, files, executorLive, showKey, hotkey, onChanged }: {
  item: CardItem; files: { name: string }[]; executorLive: boolean; showKey: boolean; hotkey: boolean; onChanged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.draft_text ?? '');
  const [busy, setBusy] = useState(false);
  const editingRef = useRef(false);
  editingRef.current = editing;
  useEffect(() => { if (!editingRef.current) setText(item.draft_text ?? ''); }, [item.draft_text, item.inv_version]);
  const jiraReply = !!item.planned && item.planned.action.startsWith('jira_');
  const suggested = (item.draft?.attachments ?? []).filter((n) => files.some((f) => f.name === n)).join('\n');
  const [attach, setAttach] = useState<string[]>([]);
  useEffect(() => { setAttach(suggested ? suggested.split('\n') : []); }, [item.id, item.inv_version, suggested]);

  const approve = useCallback(async () => {
    if (!item.planned || item.state !== 'ready' || busy) return;
    setBusy(true);
    try {
      await api('POST', `/api/issues/${item.id}/approve`, { action: item.planned.action, target: item.planned.target, text, inv_version: item.inv_version, attachments: jiraReply ? attach.filter((n) => files.some((f) => f.name === n)) : [] });
      setEditing(false);
      onChanged();
    } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(false); }
  }, [item, text, attach, files, jiraReply, busy, onChanged]);
  useEffect(() => {
    if (!hotkey) return;
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void approve(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [approve, hotkey]);
  const failure = approvalFailure(item.state, item.state_note);
  // The twin's guess for this draft version (server/twin.ts); it never posts, "Use twin's edit" only fills the edit box.
  const [twin, setTwin] = useState<{ call: string; confidence: number; why: string; edited: string | null } | null>(null);
  useEffect(() => { api<{ guess: typeof twin }>('GET', `/api/issues/${item.id}/twin?v=${item.inv_version}`).then((r) => setTwin(r.guess), () => setTwin(null)); }, [item.id, item.inv_version, item.state]);
  const toggleEdit = async () => {
    if (editing && text.trim() !== (item.draft_text ?? '')) {
      try { await api('PUT', `/api/issues/${item.id}/draft`, { text, inv_version: item.inv_version }); } catch (e) { toast((e as Error).message, 'danger'); return; }
    }
    setEditing(!editing);
  };

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        {showKey && <KeyLink k={item.key} url={item.url} />}
        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--t1)', flex: '0 1 auto', minWidth: 0 }}>{item.planned ? item.planned.note : `${item.draft?.target ?? ''} · copy and post it yourself`}</span>
        {showKey && <span title={item.title} style={{ minWidth: 0, fontSize: 12, color: 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</span>}
      </div>
      {!!item.draft?.unverified?.length && (
        <div role="alert" style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid var(--warn, #b7791f)', fontSize: 13, lineHeight: '20px', color: 'var(--t1)' }}>
          <strong>Not verified — check before approving:</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{item.draft.unverified.map((u) => <li key={u}>{u}</li>)}</ul>
        </div>
      )}
      <div className="reply-card">
        {!editing
          ? <p className="msg-text reply-body">{withMentions(text)}</p>
          : <><label htmlFor={`draft-${item.id}`} className="sr-only">Edit reply</label><textarea id={`draft-${item.id}`} className="reply-body reply-edit" autoFocus value={text} onChange={(e) => setText(e.target.value)} /></>}
        {jiraReply && files.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 14px', padding: '0 18px 10px', fontSize: 12, color: 'var(--t2)' }}>
            {files.map((f) => (
              <label key={f.name} style={{ display: 'flex', alignItems: 'center', gap: 6 }} title="Upload this file to the ticket before the comment">
                <input type="checkbox" checked={attach.includes(f.name)} onChange={(e) => setAttach((a) => (e.target.checked ? [...a, f.name] : a.filter((n) => n !== f.name)))} />
                Attach {f.name}
              </label>
            ))}
          </div>
        )}
        {twin && item.state === 'ready' && (
          <div className="twin-line">
            <span>Twin: you'd likely <b>{twin.call === 'approve' ? 'approve as is' : twin.call}</b> · {Math.round(twin.confidence * 100)}%{twin.why ? ` · ${twin.why}` : ''}</span>
            {twin.edited && <button className="btn btn-ghost" style={{ height: 24, fontSize: 12 }} onClick={() => { setText(twin.edited!); setEditing(true); }}>Use twin's edit</button>}
          </div>
        )}
        {failure && <div role="alert" style={{ padding: '0 18px 12px', fontSize: 13, lineHeight: '20px', color: '#F0B35A' }}>Last approve didn’t post: {failure}</div>}
        <div className="reply-foot">
          {item.planned && <button className="btn btn-primary" onClick={approve} disabled={busy || item.state !== 'ready'}>{busy ? 'Posting…' : item.planned.label}</button>}
          <button onClick={toggleEdit} className="btn">{editing ? 'Done editing' : 'Edit'}</button>
          <button className="btn btn-ghost" onClick={() => void navigator.clipboard.writeText(text)}>Copy</button>
          <span style={{ marginLeft: 'auto', fontSize: 12, lineHeight: '16px', color: 'var(--t3)' }}>
            {executorLive ? 'Live — posts as you' : 'Dry run — nothing is posted'}{hotkey && item.planned && <> · <span className="kbd">⌘↵</span></>}
          </span>
        </div>
      </div>
    </section>
  );
}

/** What an item that isn't ready needs, with its one button (Finish / Retry check / reconcile / retry). */
function StateLine({ id, state, note, last, onChanged }: { id: number; state: string; note: string | null; last: Approval | undefined; onChanged: () => void }) {
  const post = (path: string, body?: unknown) => api('POST', path, body).then(onChanged, (e) => toast((e as Error).message, 'danger'));
  if (!note) return null;
  return (
    <div className="card" style={{ padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
      <span title={note} style={{ flex: 1, minWidth: 0, fontSize: 14, lineHeight: '22px', color: 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{note}</span>
      {state === 'failed' && <button className="btn btn-primary" style={{ flex: 'none' }} onClick={() => post(`/api/issues/${id}/reinvestigate`)}>Retry</button>}
      {state === 'partial' && last?.status === 'partial' && (
        <button className="btn btn-primary" style={{ flex: 'none' }} title={last.action === 'slack_reply' ? 'Read the thread again (never posts twice)' : "Re-run only the steps that didn't succeed, then check the ticket again"}
          onClick={() => post(`/api/issues/${id}/finish`)}>{last.action === 'slack_reply' ? 'Retry check' : 'Finish remaining steps'}</button>
      )}
      {state === 'partial' && <button className="btn" style={{ flex: 'none' }} title="You finished it by hand (e.g. closed the ticket in Jira)" onClick={() => post(`/api/issues/${id}/reconcile`, { to: 'done' })}>Done by hand</button>}
      {state === 'needs_reconciliation' && (
        <span style={{ flex: 'none', display: 'flex', gap: 8 }}>
          <button className="btn btn-primary" onClick={() => post(`/api/issues/${id}/reconcile`, { to: 'done' })}>It went through — mark done</button>
          <button className="btn" onClick={() => post(`/api/issues/${id}/reconcile`, { to: 'ready' })}>It didn't — back to ready</button>
        </span>
      )}
    </div>
  );
}

const MEMBER_STATE: Record<string, string> = { joined: 'covered by the incident', not_ours: 'not ours', new: 'needs a reply — the session is on it', investigating: 'session is on it', waiting: 'waiting', ready: 'reply ready ↑', done: 'closed', partial: 'partly done', approved: 'posting…', failed: 'failed', needs_reconciliation: 'check by hand' };

export function IssuePage({ id, executorLive }: { id: number; executorLive: boolean }) {
  const [d, setD] = useState<IssueDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<{ sending: boolean; message: string | null }>({ sending: false, message: null });
  const [editingPosted, setEditingPosted] = useState(false);
  const [postedText, setPostedText] = useState('');

  const load = useCallback(() => api<IssueDetail>('GET', `/api/issues/${id}`).then((x) => {
    // A member's page is its incident's page.
    if (x.parent_id) { location.replace(`#/issues/${x.parent_id}`); return; }
    setD(x);
  }, (e) => setErr(e.message)), [id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => subscribe((e) => {
    if (e.type === 'issue' && (e.id === id || d?.members.some((m) => m.id === e.id))) void load();
  }), [id, load, d?.members]);

  if (err) return <main style={{ padding: 40, color: 'var(--t3)' }}>{err}</main>;
  if (!d) return <main style={{ padding: 40, color: 'var(--t3)' }}>Loading…</main>;

  const r = d.result;
  const post = async (path: string) => { try { await api('POST', path); await load(); } catch (e) { toast((e as Error).message, 'danger'); } };
  const sig = signalLabel(r?.signal_recovered, d.is_alert);
  const meta = [d.merchant, SOURCE_LABEL[d.source], `${age(d.created_at ?? d.seen_at)} ago`, r ? VERDICT[r.verdict] ?? r.verdict : null, r?.impact ?? null,
    sig.tone === 'muted' ? null : sig.text, r?.owner_if_not_ours ? `owner: ${r.owner_if_not_ours}` : null].filter(Boolean) as string[];
  const rootCard: CardItem | null = r?.draft && d.state === 'ready' ? { id: d.id, key: d.key, title: d.title, url: d.url, state: d.state, state_note: d.state_note, planned: d.planned, draft: r.draft, draft_text: d.draft_text, inv_version: d.inv_version } : null;
  const memberCards: CardItem[] = d.members.filter((m) => m.state === 'ready' && m.draft).map((m: Member) => ({ id: m.id, key: m.key, title: m.title, url: m.url, state: m.state, state_note: m.state_note, planned: m.planned, draft: m.draft, draft_text: m.draft_text, inv_version: m.inv_version }));
  const cards = [...(rootCard ? [rootCard] : []), ...memberCards];
  const ready = d.ready_in_incident.length;
  const note = actionNote(d.state, r?.action_note, d.state_note);
  const wrap = d.state === 'done' ? wrapupLine(d.wrapup_status, d.wrapup_error, d.handled_by ? d.handled_by.name ?? `session ${d.handled_by.id}` : null) : null;
  const retryWrapup = async () => {
    setRetry({ sending: true, message: null });
    try {
      const r = await api<{ sent: boolean; message: string }>('POST', `/api/issues/${id}/wrapup`);
      setRetry({ sending: false, message: r.message });
      await load();
    } catch (e) { setRetry({ sending: false, message: (e as Error).message }); }
  };
  const approveAll = async () => {
    if (!confirm(`Post ${ready} replies in order (stops at the first that fails)?`)) return;
    setBusy(true);
    try { await api('POST', `/api/issues/${id}/approve-all`); await load(); } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(false); }
  };

  return (
    <main style={{ maxWidth: 1040, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '24px 40px 40px', display: 'flex', flexDirection: 'column', gap: 20 }}>
      <header style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <KeyLink k={d.key} url={d.url} big />
          <Chip {...chipFor(d)} />
          <KwikChip k={d.kwikscout} />
          {d.members.length > 0 && <span style={{ fontSize: 12, color: 'var(--t3)' }}>Incident · {d.members.length + 1} items</span>}
          <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
            <button className="btn btn-ghost" style={{ height: 28 }} title="Ask the session to re-check the live signal and what changed" onClick={() => post(`/api/issues/${id}/reinvestigate`)} disabled={d.state === 'approved' || d.state === 'needs_reconciliation'}>{d.session ? 'Re-check' : 'Investigate'}</button>
            {d.state === 'not_ours'
              ? <button className="btn btn-ghost" style={{ height: 28 }} title="Back to New: it joins the investigation queue" onClick={() => post(`/api/issues/${id}/put-back`)}>Put back</button>
              : <button className="btn btn-ghost" style={{ height: 28 }} title="Not ours or not needed: closes it here only (nothing is posted), stops its session, no wrap-up. Put back undoes it." onClick={() => post(`/api/issues/${id}/not-ours`)} disabled={!['new', 'investigating', 'ready', 'waiting', 'failed'].includes(d.state)}>Ignore</button>}
          </span>
        </div>
        <h2 style={{ margin: 0, fontSize: 22, lineHeight: '30px', fontWeight: 600, letterSpacing: '-.016em' }}>{d.title}</h2>
        <div style={{ fontSize: 13, lineHeight: '20px', color: 'var(--t3)' }}>{meta.join(' · ')}</div>
      </header>

      {r ? (
        <p onClick={() => setMore(!more)} title={more ? '' : 'Click to show all'} style={{ margin: 0, fontSize: 15, lineHeight: '24px', color: 'var(--prose)', cursor: 'pointer', ...(more ? {} : { display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }) }}>{r.summary}</p>
      ) : (
        <>
          {d.state_note && !['new'].includes(d.state) && <p style={{ margin: 0, fontSize: 15, lineHeight: '24px', color: 'var(--prose)' }}><span className="label" style={{ marginRight: 10 }}>{d.state === 'waiting' ? 'Waiting' : 'Status'}</span>{d.state_note}</p>}
          {d.raw_excerpt && d.raw_excerpt.trim() !== d.title.trim() && <p className="msg-text" style={{ margin: 0, fontSize: 14, lineHeight: '22px', color: 'var(--t2)' }}>{d.raw_excerpt}</p>}
        </>
      )}

      {ready > 1 && (
        <div className="card" style={{ padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ flex: 1, fontSize: 14, color: 'var(--t1)' }}>{ready} replies ready in this incident</span>
          <span style={{ fontSize: 12, color: 'var(--t3)' }}>posts in order, stops at the first that fails</span>
          <button className="btn btn-primary" disabled={busy} onClick={approveAll}>{busy ? 'Posting…' : 'Approve all'}</button>
        </div>
      )}
      {cards.map((c, i) => <ReplyCard key={c.id} item={c} files={d.files} executorLive={executorLive} showKey={cards.length > 1 || c.id !== d.id} hotkey={i === 0} onChanged={() => void load()} />)}
      {!rootCard && r && <StateLine id={d.id} state={d.state} note={note} last={d.approvals.filter((a) => a.action !== 'jira_comment_edit').at(-1)} onChanged={() => void load()} />}

      {d.members.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <h3 className="label" style={{ margin: 0 }}>In this incident</h3>
          <IncidentCluster root={{ key: d.key, source: d.source }} members={d.members} />
          <div className="reply-card">
            {d.members.map((m, i) => (
              <div key={m.id} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 14px', borderTop: i ? '1px solid var(--line)' : 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <KeyLink k={m.key} url={m.url} />
                  <span title={m.title} style={{ flex: 1, minWidth: 0, fontSize: 13, color: m.state === 'joined' || m.state === 'not_ours' ? 'var(--t3)' : 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.title}</span>
                  <span style={{ flex: 'none', fontSize: 12, color: ['partial', 'failed', 'needs_reconciliation'].includes(m.state) ? '#F0B35A' : m.state === 'done' ? '#5BD49A' : 'var(--t3)' }}>{MEMBER_STATE[m.state] ?? m.state}</span>
                </div>
                {['partial', 'failed', 'needs_reconciliation'].includes(m.state) && <StateLine id={m.id} state={m.state} note={m.state_note} last={m.approvals.at(-1)} onChanged={() => void load()} />}
              </div>
            ))}
          </div>
        </section>
      )}

      {d.posted && !rootCard && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
            <h3 className="label" style={{ margin: 0 }}>Posted reply</h3>
            <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--t3)' }}>Comment on {d.posted.target} · {age(d.posted.posted_at)} ago</span>
          </div>
          <div className="reply-card">
            {!editingPosted
              ? <p className="msg-text reply-body">{withMentions(d.posted.text)}</p>
              : <><label htmlFor="posted-edit" className="sr-only">Edit the posted comment</label><textarea id="posted-edit" className="reply-body reply-edit" autoFocus value={postedText} onChange={(e) => setPostedText(e.target.value)} /></>}
            <div className="reply-foot">
              {!editingPosted ? (
                <button className="btn" disabled={d.action_running} onClick={() => { setPostedText(d.posted!.text); setEditingPosted(true); }}>{d.action_running ? 'Updating in Jira…' : 'Edit posted comment'}</button>
              ) : (
                <>
                  <button className="btn btn-primary" disabled={busy || !postedText.trim() || (postedText.trim() === d.posted.text.trim() && !/\[~[^\]\n]+\]/.test(postedText))} onClick={async () => {
                    setBusy(true);
                    try { await api('POST', `/api/issues/${id}/edit-comment`, { from: d.posted!.approval_id, text: postedText }); setEditingPosted(false); await load(); } catch (e) { toast((e as Error).message, 'danger'); } finally { setBusy(false); }
                  }}>Approve edit</button>
                  <button className="btn btn-ghost" onClick={() => setEditingPosted(false)}>Cancel</button>
                </>
              )}
              <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--t3)' }}>{executorLive ? 'Updates this comment in Jira — no new comment' : 'Dry run — nothing is changed'}</span>
            </div>
          </div>
        </section>
      )}

      {wrap && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--t3)' }}>
          <span className="label">Wrap-up</span>
          <span style={{ color: 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }} title={retry.message ?? wrap.text}>{retry.message ?? wrap.text}</span>
          {wrap.retry && <button className="btn" style={{ height: 26, fontSize: 12, flex: 'none' }} disabled={retry.sending} onClick={() => void retryWrapup()}>{retry.sending ? 'Sending…' : 'Retry'}</button>}
        </div>
      )}

      <IssueTrail id={id} version={d.inv_version} />

      {r && (r.evidence.length > 0 || r.chart || r.trace.length > 0 || r.cause) && (
        <section>
          <button onClick={() => setDetailsOpen(!detailsOpen)} aria-expanded={detailsOpen} className="btn btn-ghost" style={{ padding: '0 8px', marginLeft: -8, color: 'var(--t3)' }}>
            <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transition: 'transform .15s', transform: `rotate(${detailsOpen ? 90 : 0}deg)` }}><path d="M9 6l6 6-6 6" /></svg>
            Details · cause, {r.evidence.length} evidence{r.chart ? ', chart' : ''}{r.trace.length ? `, ${r.trace.length} steps` : ''}
          </button>
          {detailsOpen && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 10 }}>
              {r.cause && <div style={{ fontSize: 14, lineHeight: '22px', color: 'var(--prose)' }}><span className="label" style={{ marginRight: 10 }}>Cause</span>{r.cause}</div>}
              {r.chart && <Chart chart={r.chart} />}
              {r.evidence.map((ev, i) => (
                <div key={i} style={{ display: 'flex', gap: 14, alignItems: 'baseline' }}>
                  <span style={{ width: 76, flex: 'none', fontSize: 12, color: 'var(--t3)' }}>{ev.src}</span>
                  <span style={{ fontSize: 14, lineHeight: '22px', color: 'var(--prose)' }}>{ev.text}</span>
                </div>
              ))}
              {r.trace.length > 0 && (
                <ol style={{ margin: 0, padding: '0 0 0 10px', listStyle: 'none', borderLeft: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {r.trace.map((t, i) => <li key={i} style={{ display: 'flex', gap: 12, paddingLeft: 12, fontSize: 13, color: 'var(--t2)' }}><span style={{ flex: 1 }}>{t.step}</span><span style={{ fontSize: 12, color: 'var(--t3)' }}>{t.took}</span></li>)}
                </ol>
              )}
            </div>
          )}
        </section>
      )}

      {viewing && <HtmlViewer path={`/api/issues/${id}/files/${encodeURIComponent(viewing)}`} name={viewing} onClose={() => setViewing(null)} />}
      {d.files.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
            <h3 className="label" style={{ margin: 0 }}>Files</h3>
            <button className="btn btn-ghost" style={{ marginLeft: 'auto', height: 26, fontSize: 12 }} onClick={() => api('POST', `/api/issues/${id}/files/reveal`, {}).catch((e) => toast(e.message, 'danger'))}>Show in Finder</button>
          </div>
          <div className="reply-card">
            {d.files.map((f, i) => (
              <div key={f.name} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 16px', borderTop: i ? '1px solid var(--line)' : 0 }}>
                <span className="mono" style={{ fontSize: 11, color: 'var(--t3)', width: 34 }}>{f.name.split('.').pop()?.toUpperCase()}</span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 14, color: 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                <span style={{ fontSize: 12, color: 'var(--t3)' }}>{f.size < 1024 ? `${f.size} B` : f.size < 1048576 ? `${Math.round(f.size / 1024)} KB` : `${(f.size / 1048576).toFixed(1)} MB`} · {age(f.modified)} ago</span>
                <button className="btn btn-ghost" style={{ height: 28, color: 'var(--t3)' }} title="Delete this file from the issue folder"
                  onClick={() => { if (confirm(`Delete ${f.name}?`)) void api('DELETE', `/api/issues/${id}/files/${encodeURIComponent(f.name)}`).then(load, (e) => toast(e.message, 'danger')); }}>Delete</button>
                {/\.html?$/i.test(f.name) && <button className="btn" style={{ height: 28 }} onClick={() => setViewing(f.name)}>View</button>}
                <button className="btn" style={{ height: 28 }} onClick={() => openFile(`/api/issues/${id}/files/${encodeURIComponent(f.name)}`, f.name).catch((e) => toast(e.message, 'danger'))}>{f.name.toLowerCase().endsWith('.pdf') ? 'Open' : 'Download'}</button>
              </div>
            ))}
          </div>
        </section>
      )}

      <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
          <h3 className="label" style={{ margin: 0 }}>Session</h3>
          <span style={{ fontSize: 12, color: 'var(--t3)' }}>Claude Code with full tools · actions in your name wait for your OK</span>
        </div>
        <SessionView terminalId={d.session?.terminal ?? null} height={560}
          emptyText="No session yet. Start one to investigate this item." startLabel="Investigate"
          onStart={async () => { await api('POST', `/api/issues/${id}/session`); await load(); }} />
        {d.messages.length > 0 && (
          <div>
            <button className="btn btn-ghost" style={{ padding: '0 8px', marginLeft: -8, color: 'var(--t3)' }} aria-expanded={logOpen} onClick={() => setLogOpen(!logOpen)}>{logOpen ? 'Hide' : 'Show'} posting log ({d.messages.length})</button>
            {logOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 8 }}>
                {d.messages.map((m) => (
                  <div key={m.id} style={{ display: 'flex', gap: 12, fontSize: 13, lineHeight: '20px', color: 'var(--t2)' }}>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--t3)', flex: 'none', paddingTop: 1 }}>{hhmm(m.created_at)}</span>
                    <span className="msg-text" style={{ whiteSpace: 'pre-wrap' }}>{m.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
      <div style={{ fontSize: 11, color: 'var(--t3)' }} className="mono">#{d.id} · reply v{d.inv_version}{d.session ? '' : ''} <button className="btn btn-ghost" style={{ height: 20, fontSize: 11, padding: '0 4px' }} onClick={() => go('/issues')}>All issues</button></div>
    </main>
  );
}
