// Review sessions: the review the session proposed, beside its terminal. Rajath ticks, edits and posts it; the console
// posts exactly this as one GitHub review and reads it back (POST /api/sessions/:id/review/post).
import { jiraLink } from '../team.ts';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import { age } from '../ui.tsx';
import { SequenceDiagram } from '../guide/SequenceDiagram.tsx';
import type { FlowStep, Lane } from '../guide/data.ts';

export type Verdict = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
export interface ReviewDraft {
  pr: string; verdict: Verdict; summary: string; proposed: boolean;
  findings: { id: number; path: string; line: number; severity: 'high' | 'medium' | 'low' | 'nit'; body: string }[];
  posted: { at: string; url: string; verdict: Verdict; comments: number } | null;
  /** Your review on GitHub when this card is a follow-up. */
  last?: { at: string; url: string; verdict: Verdict; comments: number } | null;
  flow?: { lanes: string[]; today: FlowStep[]; next: FlowStep[] } | null;
}
interface DiffStep { from: string; to: string; label: string; what?: string; change?: 'added' | 'changed' | 'removed' }

/** The PR's flow, today vs with the PR: the changed arrows are coloured, click one for what it does. */
function FlowDiff({ flow }: { flow: { lanes: string[]; today: DiffStep[]; next: DiffStep[] } }) {
  const [side, setSide] = useState<'today' | 'next'>('next');
  const [sel, setSel] = useState(0);
  const steps = side === 'today' ? flow.today : flow.next;
  const lanes: Record<string, Lane> = Object.fromEntries(flow.lanes.map((k) => [k, { name: k, color: '#8C8C96', what: '' }])) // grey: only what the PR changes is coloured;
  const s = steps[Math.min(sel, steps.length - 1)];
  const n = (k: DiffStep['change']) => (side === 'today' ? flow.today : flow.next).filter((x) => x.change === k).length;
  return (
    <div className="ses-flow">
      <div className="ses-review-label" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <span>Flow</span>
        <div className="seg" role="radiogroup" aria-label="Flow">
          {([['today', 'Today'], ['next', 'With this PR']] as const).map(([k, l]) => <button key={k} role="radio" aria-checked={side === k} className={side === k ? 'on' : ''} onClick={() => { setSide(k); setSel(0); }}>{l}</button>)}
        </div>
        <span className="ses-flow-key">{side === 'next' ? <>{n('added')} added · {n('changed')} changed</> : <>{n('removed')} removed by the PR</>}</span>
      </div>
      <SequenceDiagram flow={{ id: `rv-${side}`, name: side, sub: '', summary: '', lanes: flow.lanes, steps: steps.map((x) => ({ ...x, what: x.what ?? '' })) }} lanes={lanes} selected={sel} onSelect={setSel} />
      {s && <div className="ses-flow-what"><b>{sel + 1}. {s.label}</b>{s.change ? <span className={`ch ${s.change}`}>{s.change}</span> : null}{s.what ? ` ${s.what}` : ''}</div>}
    </div>
  );
}
interface PrInfo { url: string; title: string | null; checks: { pass: number; fail: number; pending: number; base?: number }; review: string | null }

const VERDICTS: [Verdict, string][] = [['APPROVE', 'Approve'], ['REQUEST_CHANGES', 'Request changes'], ['COMMENT', 'Comment']];
const POST_AS: Record<Verdict, string> = { APPROVE: 'Approve & post', REQUEST_CHANGES: 'Request changes & post', COMMENT: 'Post comment' };
const POSTED: Record<Verdict, string> = { APPROVE: 'Approved', REQUEST_CHANGES: 'Changes requested', COMMENT: 'Commented' };
const GH_NOW: Record<string, Verdict | undefined> = { APPROVED: 'APPROVE', CHANGES_REQUESTED: 'REQUEST_CHANGES' };
const SEV: Record<string, string> = { high: '#F26B6B', medium: '#F0B35A', low: 'var(--t2)', nit: 'var(--t3)' };

/** Reads like text; grows with its content; edits in place. */
function AutoText({ value, onChange, disabled, label }: { value: string; onChange: (v: string) => void; disabled?: boolean; label: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { const t = ref.current; if (t) { t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; } }, [value]);
  return <textarea ref={ref} className="ses-review-text" rows={1} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label={label} />;
}

export const prName = (url: string) => url.replace(/^https:\/\/github\.com\/[^/]+\//, '').replace('/pull/', '#');

export function ReviewCard({ id, review, pr, pages, onPosted, tabs, jiraKey }: { id: number; review: ReviewDraft; pr: PrInfo | null; pages: { url: string; title: string }[]; onPosted: () => void; tabs?: ReactNode; jiraKey?: string | null }) {
  const [verdict, setVerdict] = useState<Verdict>(review.verdict);
  const [body, setBody] = useState(review.summary);
  const [ticked, setTicked] = useState<Record<number, boolean>>({});
  const [text, setText] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A new proposal (re-review) replaces the card's contents; a reload of the same one (new array, same text) keeps his ticks and edits.
  const proposal = JSON.stringify([review.summary, review.verdict, review.findings]);
  useEffect(() => {
    setVerdict(review.verdict); setBody(review.summary); setError(null);
    setTicked(Object.fromEntries(review.findings.map((f) => [f.id, f.severity !== 'nit'])));
    setText(Object.fromEntries(review.findings.map((f) => [f.id, f.body])));
  }, [proposal]); // eslint-disable-line react-hooks/exhaustive-deps

  const ci = pr ? (pr.checks.fail ? [`CI ${pr.checks.fail} failing`, '#F26B6B'] : pr.checks.pending ? ['CI running', 'var(--t3)'] : pr.checks.pass ? ['CI passing', '#5BD49A'] : null) : null;
  // Tabs name the PR when there are several; one line of quiet facts under them (no second PR header).
  const head = (<>
    {tabs}
    <div className="ses-review-meta">
      {!tabs && <span className="mono" style={{ color: 'var(--t1)' }}>{prName(review.pr)}</span>}
      {ci && <span style={{ color: ci[1] }}>{ci[0]}</span>}
      {pr?.checks.base ? <span>{pr.checks.base} broken on base</span> : null}
      <span style={{ marginLeft: 'auto', display: 'flex', gap: 12, minWidth: 0 }}>
        {pages.map((p) => <a key={p.url} href={p.url} target="_blank" rel="noreferrer noopener" title={p.title}>Review page ↗</a>)}
        {jiraKey && <a href={jiraLink(jiraKey)} target="_blank" rel="noreferrer noopener" title={`Open ${jiraKey} in Jira`}>{jiraKey} ↗</a>}
        <a href={review.pr} target="_blank" rel="noreferrer noopener">GitHub ↗</a>
      </span>
    </div>
  </>);
  if (!review.proposed) {
    return <div className="ses-review">{head}<div className="ses-review-body" style={{ color: 'var(--t3)' }}>Reviewing… the review shows here when the session has it ready.</div></div>;
  }
  const n = review.findings.filter((f) => ticked[f.id]).length;
  const post = async () => {
    setBusy(true); setError(null);
    try {
      await api('POST', `/api/sessions/${id}/review/post`, { pr: review.pr, verdict, body, findings: review.findings.filter((f) => ticked[f.id]).map((f) => ({ id: f.id, body: text[f.id] ?? f.body })) });
      onPosted();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="ses-review">
      {head}
      <div className="ses-review-body">
        <div>
          <div className="ses-review-label">Verdict</div>
          <div className="ses-verdict" role="radiogroup" aria-label="Verdict">
            {VERDICTS.map(([v, label]) => <button key={v} role="radio" aria-checked={v === verdict} className={`v-${v}${v === verdict ? ' on' : ''}`} onClick={() => setVerdict(v)}>{label}</button>)}
          </div>
        </div>
        <div>
          <div className="ses-review-label">Summary</div>
          <AutoText value={body} onChange={setBody} label="Review summary" />
        </div>
        {review.flow && <FlowDiff flow={review.flow} />}
        {review.findings.length > 0 && <div>
          <div className="ses-review-label">Comments</div>
          {review.findings.map((f) => (
            <div key={f.id} className="ses-finding" style={{ opacity: ticked[f.id] ? 1 : 0.45 }}>
              <input type="checkbox" checked={!!ticked[f.id]} onChange={(e) => setTicked({ ...ticked, [f.id]: e.target.checked })} aria-label={`Include ${f.path}:${f.line}`} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12, marginBottom: 2, display: 'flex', gap: 8, minWidth: 0 }}>
                  <span style={{ color: SEV[f.severity], fontWeight: 600, textTransform: 'capitalize', flex: 'none' }}>{f.severity}</span>
                  <span className="mono" title={`${f.path}:${f.line}`} style={{ color: 'var(--t3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.path}:{f.line}</span>
                </div>
                <AutoText value={text[f.id] ?? f.body} disabled={!ticked[f.id]} onChange={(v) => setText({ ...text, [f.id]: v })} label={`Comment on ${f.path}:${f.line}`} />
              </div>
            </div>
          ))}
        </div>}
      </div>
      <div className="ses-review-foot">
        {error ? <span style={{ color: '#F59A9A' }}>{error}</span>
          : review.posted ? <span style={{ display: 'flex', gap: 8, minWidth: 0 }}><a href={review.posted.url} target="_blank" rel="noreferrer noopener" style={{ color: '#5BD49A' }}>{POSTED[review.posted.verdict]} · {age(review.posted.at)} ago ↗</a>
            {/* A later review on GitHub (one clicked there, or another reviewer's) changed where the PR stands. */}
            {GH_NOW[pr?.review ?? ''] && GH_NOW[pr!.review!] !== review.posted.verdict && <span style={{ color: '#F0B35A' }} title="The PR's review state on GitHub now">· GitHub now: {POSTED[GH_NOW[pr!.review!]!].toLowerCase()}</span>}</span>
          : <span style={{ display: 'flex', gap: 8, minWidth: 0 }}>{review.last && <a href={review.last.url} target="_blank" rel="noreferrer noopener" style={{ color: '#5BD49A' }} title="Your review on GitHub now; this card is a follow-up">{POSTED[review.last.verdict]} · {age(review.last.at)} ago ↗ ·</a>}<span>{review.last ? 'follow-up: ' : ''}{review.findings.length ? `${n} of ${review.findings.length} comment${review.findings.length === 1 ? '' : 's'} included` : 'No inline comments'}</span></span>}
        {review.posted
          ? <button className="btn btn-ghost" style={{ height: 28, fontSize: 12 }} disabled={busy || !body.trim()} onClick={() => void post()}>{busy ? 'Posting…' : 'Post again'}</button>
          : <button className={`ses-post v-${verdict}`} disabled={busy || !body.trim()} onClick={() => void post()}>{busy ? 'Posting…' : POST_AS[verdict]}</button>}
      </div>
    </div>
  );
}
