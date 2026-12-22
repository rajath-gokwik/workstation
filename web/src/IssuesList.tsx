import { useEffect, useMemo, useState } from 'react';
import { approvalFailure, isExecuting, issueCounts } from './display.ts';
import type { AppState, IssueSummary } from './types.ts';
import { KeyLink, KwikChip } from './IssuePage.tsx';
import { age, Chip, chipFor, go, hhmm } from './ui.tsx';
import { openAddJira } from './JiraImportDialog.tsx';

const isToday = (iso: string | null) => !!iso && new Date(iso).toDateString() === new Date().toDateString();

function partOfDay(d: Date): string {
  const h = d.getHours();
  const day = d.toLocaleDateString('en-GB', { weekday: 'long' });
  return `${day} ${h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night'}`;
}

function oneLiner(i: IssueSummary, held: boolean): string {
  if (i.state === 'new' && !i.state_note && held) return 'Queued: starts when memory frees up (see Machine). Open it and click Investigate to start it now.';
  if (i.state === 'investigating' || i.state === 'new' || i.state === 'failed' || !i.summary) return i.state_note ?? (i.state === 'new' ? 'Queued for investigation' : '');
  const failure = approvalFailure(i.state, i.state_note);
  if (failure) return `Last approve didn’t post: ${failure}`;
  return i.ai_title ? `${i.ai_title}` : (i.summary.match(/^.*?[.!?](\s|$)/)?.[0] ?? i.summary).trim();
}

const ACTION = ['ready', 'failed', 'partial', 'needs_reconciliation'];

/** The issue's session is waiting on Rajath: a keypress, or its turn ended without a reply card. */
const needsYou = (i: IssueSummary) => i.session?.status === 'asking' || (i.state === 'investigating' && (i.session?.status === 'idle' || i.session?.status === 'stopped'));

export function IssuesList({ issues, state }: { issues: IssueSummary[]; state: AppState | null }) {
  const [showNotOurs, setShowNotOurs] = useState(false);
  const [cursor, setCursor] = useState(0);

  // Incidents: members are listed under their incident (one row each), and an incident needs you when any item does.
  const members = useMemo(() => {
    const m = new Map<number, IssueSummary[]>();
    for (const i of issues) if (i.parent_id) m.set(i.parent_id, [...(m.get(i.parent_id) ?? []), i]);
    return m;
  }, [issues]);
  const roots = useMemo(() => issues.filter((i) => !i.parent_id), [issues]);
  const memberAction = (i: IssueSummary) => (members.get(i.id) ?? []).some((m) => ACTION.includes(m.state));
  const groups = useMemo(() => {
    const by = (f: (i: IssueSummary) => boolean) => roots.filter(f);
    return [
      { id: 'needs', title: 'Needs you', color: '#F0B35A', items: by((i) => ACTION.includes(i.state) || needsYou(i) || memberAction(i)) },
      { id: 'inv', title: 'Investigating', color: '#8E95FF', items: by((i) => (i.state === 'new' || i.state === 'investigating') && !needsYou(i) && !memberAction(i)) },
      // Approved live and still posting: steps or the read-back are running. Not done until the executor says so.
      { id: 'exec', title: 'Executing', color: '#8E95FF', items: by((i) => isExecuting(i.state, i.state_note)) },
      { id: 'wait', title: 'Waiting', color: '#8C8C96', items: by((i) => i.state === 'waiting' && !memberAction(i)) },
      { id: 'done', title: 'Done today', color: '#5BD49A', items: by((i) => ((i.state === 'done' && !memberAction(i)) || (i.state === 'approved' && !isExecuting(i.state, i.state_note)) || (showNotOurs && i.state === 'not_ours')) && isToday(i.updated_at)) },
    ].filter((g) => g.id !== 'exec' || g.items.length > 0); // Executing shows only while something posts
  }, [roots, members, showNotOurs]);
  const flat = groups.flatMap((g) => g.items);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('textarea,input')) return;
      if (e.key === 'j') setCursor((c) => Math.min(c + 1, flat.length - 1));
      else if (e.key === 'k') setCursor((c) => Math.max(c - 1, 0));
      else if (e.key === 'Enter' && flat[cursor]) go(`/issues/${flat[cursor].id}`);
      else if (e.key === 'o' && flat[cursor]?.url && /^https:\/\//.test(flat[cursor].url!)) window.open(flat[cursor].url!, '_blank', 'noopener');
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flat, cursor]);

  const counts = issueCounts(roots); // one incident = one row: its members and joined chatter don't count again (PM #24)
  const watcherShort = state?.watcher.on ? `watching${state.watcher.nextTickAt ? `, next check ${hhmm(state.watcher.nextTickAt)}` : ''}` : 'watcher off';
  const kpi = (value: number, label: string, color: string, tip: string) => (
    <div key={label} title={tip} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: 24, lineHeight: '30px', fontWeight: 600, letterSpacing: '-.02em', color }}>{value}</span>
      <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--t3)' }}>{label}</span>
    </div>
  );
  let idx = -1;

  return (
    <main style={{ maxWidth: 1180, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: '40px 40px 48px', display: 'flex', flexDirection: 'column', gap: 32 }}>
      <section style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 24 }}>
        <div style={{ flex: '1 1 360px', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 13, color: 'var(--t3)', display: 'flex', alignItems: 'center', gap: 6 }}>
            {partOfDay(new Date())} · {watcherShort}
            <span aria-hidden="true">·</span>
            <button className="btn btn-ghost" style={{ height: 22, fontSize: 12, padding: '0 6px', color: 'var(--t3)' }} title="Bring in one Jira ticket as an issue" onClick={openAddJira}>Add Jira ticket</button>
          </div>
          <h2 style={{ margin: 0, fontSize: 28, lineHeight: '36px', fontWeight: 600, letterSpacing: '-.028em' }}>Issues</h2>
          {issues.length === 0 && <div style={{ fontSize: 14, lineHeight: '22px', color: 'var(--t2)' }}>No issues yet. Turn the watcher on, or press Refresh to check Jira and Slack once.</div>}
        </div>
        <div style={{ display: 'flex', gap: 28, alignItems: 'flex-end' }}>
          {kpi(counts.raisedToday, 'raised today', 'var(--t1)', 'Tickets and posts created today (by their own date, not when Workstation picked them up)')}
          {kpi(counts.open, 'open', 'var(--t1)', 'Everything not done and not someone else’s')}
          {kpi(counts.closedToday, 'closed today', '#5BD49A', 'Done today')}
        </div>
      </section>

      {groups.map((g) => (
        <section key={g.id} aria-label={g.title} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 16px' }}>
            <span className="dot" style={{ background: g.color }} />
            <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--t1)' }}>{g.title}</span>
            <span style={{ fontSize: 13, color: 'var(--t3)' }}>{g.items.length}</span>
            {g.id === 'done' && (
              <button className="btn btn-ghost" style={{ marginLeft: 'auto', height: 24, fontSize: 12, padding: '0 8px' }} aria-pressed={showNotOurs} onClick={() => setShowNotOurs((v) => !v)}>
                {showNotOurs ? 'Hide not ours' : 'Show not ours'}
              </button>
            )}
          </div>
          <div className={g.id === 'needs' && g.items.length ? 'card' : ''} style={{ padding: g.id === 'needs' && g.items.length ? 4 : 0 }}>
            {g.items.map((it) => {
              idx++;
              const mine = idx;
              const ms = members.get(it.id) ?? [];
              const ready = [it, ...ms].filter((x) => x.state === 'ready').length;
              const chip = memberAction(it) && !ACTION.includes(it.state) ? { label: ready ? `${ready} repl${ready === 1 ? 'y' : 'ies'} ready` : 'Needs you', tone: 'warn' as const } : chipFor(it);
              return (
                <div key={it.id} role="button" tabIndex={0} onClick={() => go(`/issues/${it.id}`)} onKeyDown={(e) => { if (e.key === 'Enter') go(`/issues/${it.id}`); }} onMouseEnter={() => setCursor(mine)} className={'row' + (cursor === mine ? ' cursor' : '')}>
                  <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex' }}><KeyLink k={it.key} url={it.url} /></span>
                      <span style={{ fontSize: 14, lineHeight: '20px', fontWeight: 500, letterSpacing: '-.011em', color: 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.title}</span>
                      {ms.length > 0 && <span style={{ fontSize: 12, color: 'var(--t3)', flex: 'none' }} title={ms.map((m) => `${m.key} ${m.title}`).join('\n')}>+{ms.length} in incident</span>}
                    </span>
                    <span style={{ fontSize: 13, lineHeight: '20px', color: 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {oneLiner(it, !!state?.queueHeld) || ' '}
                    </span>
                  </span>
                  <span style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 12 }}>
                    {it.kwikscout && it.kwikscout.stage !== 'none' && <KwikChip k={it.kwikscout} />}
                    <Chip {...chip} />
                    <span style={{ width: 28, textAlign: 'right', fontSize: 12, color: 'var(--t3)' }}>{age(it.created_at ?? it.seen_at)}</span>
                  </span>
                </div>
              );
            })}
            {g.items.length === 0 && <div style={{ padding: '6px 16px', fontSize: 13, color: 'var(--t3)' }}>None</div>}
          </div>
        </section>
      ))}

      <div style={{ display: 'flex', gap: 16, justifyContent: 'center', fontSize: 12, color: 'var(--t3)' }}>
        <span><span className="kbd">J</span> <span className="kbd">K</span> move</span>
        <span><span className="kbd">↵</span> open</span>
        <span><span className="kbd">O</span> open in Jira / Slack</span>
        <span><span className="kbd">⌘K</span> commands</span>
      </div>
    </main>
  );
}
