// My PRs (GitHub, created by you; #/prs) and the review queue (the sprint board's review column assigned to you and what
// you add; shown on #/reviews when no review is open, #89). GitHub review requests are not a source: devs add you on
// PRs that aren't yours to review (9 requests, 2 real reviews, 10 Dec). Data: GET /api/prs returns the last snapshot at once and reads again in the background when it is old.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, subscribe } from './api.ts';
import { refreshTerminals } from './terminals/store.ts';
import { toast } from './terminals/toast.ts';
import { age, go } from './ui.tsx';
import { KeyLink } from './IssuePage.tsx';
import { jiraLink } from './team.ts';
import { parked } from './display.ts';

interface Checks { pass: number; fail: number; pending: number; base?: number }
interface Pr { url: string; repo: string; number: number; title: string; author: string; draft: boolean; updated_at: string; checks: Checks | null; review: string | null; you?: 'APPROVED' | 'CHANGES_REQUESTED' | null }
interface Mine extends Pr { session: { id: number; name: string; pages: { url: string; title: string }[] } | null }
interface ReviewRow {
  key: string | null; title: string; dev: string; status: string | null; prs: Pr[]; own: number; added: string | null;
  release?: { name: string; date: string | null; released: boolean } | null;
  session: { id: number; name: string; review: 'none' | 'proposed' | 'posted'; verdict: string | null; followUp?: boolean; toPost?: number; total?: number } | null;
}
interface Data { mine: Mine[]; reviews: ReviewRow[]; read_at: string | null; board_error: string | null; reading: boolean; error: string | null }

type Tone = 'ok' | 'warn' | 'bad' | 'acc' | '';
const COLOR: Record<Tone, string> = { ok: '#5BD49A', warn: '#F0B35A', bad: '#F26B6B', acc: '#8E95FF', '': 'var(--t2)' };
function Chip({ text, tone = '' }: { text: string; tone?: Tone }) {
  return <span style={{ fontSize: 11, lineHeight: '18px', padding: '0 8px', borderRadius: 999, border: `1px solid ${tone ? COLOR[tone] + '66' : 'var(--line2)'}`, color: COLOR[tone], whiteSpace: 'nowrap' }}>{text}</span>;
}

const ci = (p: Pr): [string, Tone] => !p.checks ? ['—', ''] : p.checks.fail ? ['failing', 'bad'] : p.checks.pending ? ['running', ''] : p.checks.pass ? ['passing', 'ok'] : p.checks.base ? ['', ''] : ['no checks', ''];
/** Checks that fail on the base branch too: a grey note, never the PR's own state (same words everywhere). */
export const baseNote = (n?: number) => (n ? `${n} broken on base` : '');
const review = (p: Pr): [string, Tone] => p.review === 'APPROVED' ? ['approved', 'ok'] : p.review === 'CHANGES_REQUESTED' ? ['changes asked', 'warn'] : ['waiting', ''];
/** How the dev's PR stands (first PR that isn't fine wins). */
function devState(r: ReviewRow): [string, Tone] {
  if (!r.prs.length) return r.own ? ['your PR', 'acc'] : ['no PR linked', ''];
  if (r.prs.some((p) => p.draft)) return ['draft', ''];
  if (r.prs.every((p) => !p.checks)) return ['—', '']; // a review session's PR: CI not read here
  if (r.prs.some((p) => p.checks?.fail)) return ['CI failing', 'bad'];
  if (r.prs.some((p) => p.review === 'CHANGES_REQUESTED')) return ['changes asked', 'warn'];
  if (r.prs.some((p) => p.checks?.pending)) return ['CI running', ''];
  return ['CI passing', 'ok'];
}
const VERB: Record<string, string> = { APPROVE: 'approved', REQUEST_CHANGES: 'asked changes', COMMENT: 'commented' };
/** Every PR has your review on GitHub with no commit after it: done on your side until the dev pushes again. */
const reviewedByYou = (r: ReviewRow) => r.prs.length > 0 && r.prs.every((p) => p.you);
// Anything proposed and not posted reads "to post", as Home says it, follow-ups included (PM #33).
const mine = (s: ReviewRow['session']): [string, Tone] | null => !s ? null
  : s.toPost ? [(s.total ?? 1) > 1 ? `${s.toPost} of ${s.total} to post` : 'ready to post', 'acc']
  : s.review === 'posted' || (s.followUp && s.verdict) ? [`you ${VERB[s.verdict ?? 'COMMENT']}`, 'ok'] : s.review === 'proposed' ? ['ready to post', 'acc'] : ['reviewing…', ''];
const short = (p: Pr) => `${p.repo.replace(/^gokwik\./, '').replace(/\.getkwik\.co$/, '')}#${p.number}`;

const COLS_MINE = '170px 1fr 190px 120px 44px';
const COLS_REV = '140px 1fr 140px 120px 110px 130px 24px';
const head: React.CSSProperties = { display: 'grid', gap: 12, padding: '0 10px 4px', fontSize: 11, color: 'var(--t3)', textTransform: 'uppercase', letterSpacing: '.05em' };
const rowStyle: React.CSSProperties = { display: 'grid', gap: 12, alignItems: 'center', padding: '7px 10px', borderRadius: 7 };
const ellipsis: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const h4: React.CSSProperties = { margin: 0, fontSize: 12, color: 'var(--t3)', textTransform: 'uppercase', letterSpacing: '.06em', fontWeight: 600 };

export function PrsPage({ only }: { only: 'mine' | 'reviews' }) {
  const [d, setD] = useState<Data | null>(null);
  const [adding, setAdding] = useState(false);
  const [ref, setRef] = useState('');
  /** Set while the box links a PR to this ticket instead of adding. */
  const [linkKey, setLinkKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = useCallback(async (refresh = false) => {
    try {
      const x = await api<Data>('GET', `/api/prs${refresh ? '?refresh=1' : ''}`);
      setD(x);
      if (poll.current) clearTimeout(poll.current);
      if (x.reading || refresh) poll.current = setTimeout(() => void load(), 3000); // until the background read lands
    } catch (e) { toast((e as Error).message, 'danger'); }
  }, []);
  useEffect(() => {
    void load();
    const off = subscribe((e) => { if (e.type === 'session') void load(); });
    return () => { off(); if (poll.current) clearTimeout(poll.current); };
  }, [load]);

  const post = async (path: string, body: unknown) => {
    setBusy(true);
    try { await api('POST', path, body); await load(); return true; } catch (e) { toast((e as Error).message, 'danger'); return false; } finally { setBusy(false); }
  };
  const add = async () => {
    if (!ref.trim()) return;
    const ok = linkKey ? await post('/api/prs/link', { key: linkKey, url: ref.trim() }) : await post('/api/prs/add', { ref: ref.trim() });
    if (ok) { setRef(''); setAdding(false); setLinkKey(null); }
  };
  // #100: open it only once the session list has it, or the page says "doesn't exist any more".
  const startReview = async (urls: string[]) => {
    setBusy(true);
    try { const t = await api<{ id: number }>('POST', '/api/prs/review', { urls }); await refreshTerminals(); go(`/reviews/${t.id}`); } catch (e) { toast((e as Error).message, 'danger'); setBusy(false); }
  };
  const linkPr = (key: string) => { setLinkKey(key); setRef(''); setAdding(true); };

  const [showDeploy, setShowDeploy] = useState(false);
  const [showReviewed, setShowReviewed] = useState(false);
  const deploys = d ? d.mine.filter(parked) : [];
  const prs = d ? [...d.mine.filter((p) => !parked(p)), ...(showDeploy ? deploys : [])] : [];
  const row = (r: ReviewRow) => {
    const [ds, dt] = devState(r);
    // A later change request on GitHub outranks the approve this page posted.
    const me = r.session?.review === 'posted' && r.session.verdict === 'APPROVE' && r.prs.some((p) => p.review === 'CHANGES_REQUESTED') ? ['changes requested', 'warn'] as [string, Tone] : mine(r.session) ?? (reviewedByYou(r) ? (r.prs.every((p) => p.you === 'APPROVED') ? ['you approved', 'ok'] : ['you asked changes', 'ok']) as [string, Tone] : null);
    const done = r.session?.review === 'posted' || reviewedByYou(r);
    const firstOpen = r.prs[0];
    const open = r.session ? () => go(`/reviews/${r.session!.id}`) : null; // the whole row opens its review
    return (
      <div key={r.key ?? r.added ?? r.title} className="row" style={{ ...rowStyle, gridTemplateColumns: COLS_REV, opacity: done ? 0.5 : 1, cursor: open ? 'pointer' : undefined }}
        role={open ? 'link' : undefined} tabIndex={open ? 0 : undefined} title={open ? 'Open the review' : undefined}
        onClick={(e) => { if (open && !(e.target as HTMLElement).closest('a,button')) open(); }} onKeyDown={(e) => { if (open && e.key === 'Enter' && e.target === e.currentTarget) open(); }}>
        <span style={{ minWidth: 0 }}>{r.key ? <KeyLink k={r.key} url={jiraLink(r.key)} /> : <span className="mono" style={{ fontSize: 12, color: 'var(--t2)' }}>{firstOpen ? short(firstOpen) : ''}</span>}</span>
        <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <span style={ellipsis} title={r.title}>{r.title}</span>
          {(r.prs.length > 0 || r.added) && <span style={{ fontSize: 12, color: 'var(--t3)', ...ellipsis }}>
            {r.key && r.prs.map((p) => <a key={p.url} href={p.url} target="_blank" rel="noreferrer noopener" style={{ color: 'var(--t3)', marginRight: 8 }}>{short(p)}</a>)}
            {r.added && 'added by you'}
          </span>}
        </span>
        <span style={{ fontSize: 13, color: 'var(--t2)', ...ellipsis }}>{r.dev}</span>
        <span><Chip text={ds} tone={dt} /></span>
        <span title={r.release ? `Fix version: ${r.release.name}` : r.key ? 'No Fix version on the ticket' : undefined}>{r.release ? <Chip text={`${r.release.released ? 'Released ' : ''}${r.release.date ? new Date(`${r.release.date}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : r.release.name}`} tone={r.release.released ? 'ok' : 'acc'} /> : <span style={{ color: 'var(--t3)' }}>—</span>}</span>
        <span style={{ justifySelf: 'end', display: 'flex', gap: 6, alignItems: 'center' }}>
          {me ? <Chip text={me[0]} tone={me[1]} />
            : firstOpen ? <button className="btn btn-primary" style={{ height: 26, fontSize: 12 }} disabled={busy} onClick={() => void startReview(r.prs.map((p) => p.url))}>Review</button>
            : r.key && !r.own ? <button className="btn" style={{ height: 26, fontSize: 12 }} disabled={busy} onClick={() => linkPr(r.key!)}>Link PR</button> : null}
        </span>
        <span>{r.added && <button className="btn btn-ghost" title="Remove" aria-label="Remove" style={{ height: 22, width: 22, padding: 0, fontSize: 13 }} onClick={() => void post('/api/prs/remove', { ref: r.added })}>×</button>}</span>
      </div>
    );
  };
  const toReview = (d?.reviews ?? []).filter((r) => !reviewedByYou(r));
  const reviewed = (d?.reviews ?? []).filter(reviewedByYou);
  return (
    <main className="prs-page" style={{ maxWidth: 1100 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, fontSize: 12, color: 'var(--t3)' }}>
        <span>{!d ? 'Loading…' : d.read_at ? `Updated ${age(d.read_at)} ago` : 'Not read yet'}{d?.reading ? ' · reading…' : ''}
          {/* A failed refresh over a list we already have is a quiet note, not a red banner (a network blip stayed red for 30 min, 21 Dec). */}
          {d?.error && d.read_at && !d.reading && <span title={d.error}> · last refresh failed, showing this list</span>}</span>
        <button className="btn btn-ghost" style={{ height: 26, fontSize: 12, marginLeft: 'auto' }} disabled={d?.reading} onClick={() => void load(true)}>Refresh</button>
      </div>
      {d?.error && !d.read_at && <div style={{ color: '#F59A9A', fontSize: 13, marginBottom: 12 }}>{d.error}</div>}

      {only === 'mine' && <section style={{ marginBottom: 28 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 8 }}>
          <h4 style={h4}>My PRs · {d ? d.mine.length - deploys.length : 0}</h4><span style={{ fontSize: 12, color: 'var(--t3)' }}>GitHub · created by you · open · active in the last 30 days</span>
        </div>
        {d && !prs.length && <div style={{ color: 'var(--t3)', fontSize: 13, padding: '6px 10px' }}>{d.read_at ? 'No open PRs.' : 'Reading GitHub…'}</div>}
        {!!prs.length && <div style={{ ...head, gridTemplateColumns: COLS_MINE }}><span>PR</span><span>Title</span><span>CI</span><span>Review</span><span /></div>}
        {prs.map((p) => {
          const [c, ct] = ci(p); const [r, rt] = review(p);
          return (
            <div key={p.url} className="row" style={{ ...rowStyle, gridTemplateColumns: COLS_MINE, opacity: parked(p) ? 0.45 : 1, cursor: 'pointer' }}
              onClick={() => (p.session ? go(`/sessions/${p.session.id}`) : window.open(p.url, '_blank', 'noopener'))}>
              <a className="mono" href={p.url} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} title={`${p.repo}#${p.number}`} style={{ fontSize: 12, color: 'var(--t2)', textDecoration: 'none', ...ellipsis }}>{short(p)}</a>
              <span style={ellipsis} title={p.title}>{p.title}{p.session?.pages.map((g) => <a key={g.url} href={g.url} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} title={g.title} style={{ marginLeft: 8, fontSize: 12, color: 'var(--t3)' }}>↗ {g.title}</a>)}</span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>{c && <Chip text={c} tone={ct} />}{p.checks?.base ? <span style={{ fontSize: 11, color: 'var(--t3)' }}>{baseNote(p.checks.base)}</span> : null}</span>
              <span><Chip text={r} tone={rt} /></span>
              <span style={{ fontSize: 12, color: 'var(--t3)', textAlign: 'right' }}>{age(p.updated_at)}</span>
            </div>
          );
        })}
        {deploys.length > 0 && <button className="btn btn-ghost" style={{ height: 26, fontSize: 12, color: 'var(--t3)', marginTop: 4 }} onClick={() => setShowDeploy(!showDeploy)}>{showDeploy ? 'Hide' : `${deploys.length} deploy PR${deploys.length === 1 ? '' : 's'} ▸`}</button>}
      </section>}

      {only === 'reviews' && <section>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 8 }}>
          <h4 style={h4}>To review · {toReview.length}</h4><span style={{ fontSize: 12, color: 'var(--t3)' }}>Sprint board · Code Review · assigned to you, what you add, and your open review sessions</span>
          <button className="btn" style={{ height: 26, fontSize: 12, marginLeft: 'auto' }} onClick={() => { setLinkKey(null); setAdding(!adding); }}>+ Add</button>
        </div>
        {adding && (
          <form style={{ display: 'flex', gap: 8, marginBottom: 10 }} onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <span className="field oc-input" style={{ flex: 1 }}><input autoFocus value={ref} onChange={(e) => setRef(e.target.value)} placeholder={linkKey ? `PR link for ${linkKey}` : 'PR link or ticket key (CHECKOUT-123)'} aria-label="PR link or ticket key" spellCheck={false} /></span>
            <button className="btn btn-primary" style={{ height: 32, fontSize: 12 }} disabled={busy || !ref.trim()}>{linkKey ? 'Link' : 'Add'}</button>
          </form>
        )}
        {d?.board_error && <div style={{ color: 'var(--t3)', fontSize: 12, marginBottom: 8 }}>Couldn't read the board this time ({d.board_error}); showing the last list.</div>}
        {d && !d.reviews.length && <div style={{ color: 'var(--t3)', fontSize: 13, padding: '6px 10px' }}>{d.read_at ? 'Nothing to review.' : 'Reading Jira…'}</div>}
        {!!d?.reviews.length && <div style={{ ...head, gridTemplateColumns: COLS_REV }}><span>Ticket</span><span>Title</span><span>Dev</span><span>Dev's PR</span><span>Release</span><span /><span /></div>}
        {toReview.map(row)}
        {reviewed.length > 0 && <>
          <button className="btn btn-ghost" style={{ height: 26, fontSize: 12, color: 'var(--t3)', marginTop: 8 }} aria-expanded={showReviewed} onClick={() => setShowReviewed(!showReviewed)}>{showReviewed ? '▾' : '▸'} Reviewed by you · {reviewed.length}</button>
          {showReviewed && reviewed.map(row)}
        </>}
      </section>}
    </main>
  );
}
