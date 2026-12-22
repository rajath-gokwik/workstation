// Destinations-only sidebar: search, Home, Issues, Sessions, My PRs, Notes, Machine, Data, Maintainer (the
// built-in terminal with the improvement queue), and a footer with Setup and the usage meters (the Guide opens from each page's Explain this page and ⌘K) (memory opens
// Machine). Item lists live in the pages (ListColumn).
import type { ReactNode } from 'react';
import { isReview, listed, sessionHref, sessionState } from '../sessions/SessionsNav.tsx';
import { starred, taskName } from '../sessions/TasksBoard.tsx';
import { STATUS_COLOR, STATUS_LABEL, useTerminals } from '../terminals/store.ts';
import type { AppState } from '../types.ts';
import { age } from '../ui.tsx';
import { UpdateButton } from './Update.tsx';
import { UsageButton } from './Usage.tsx';
import './shell.css';

export type Section = 'home' | 'issues' | 'sessions' | 'reviews' | 'prs' | 'notes' | 'knowledge' | 'machine' | 'dev' | 'data' | 'guide' | 'setup';

const Icon = ({ children }: { children: ReactNode }) => (
  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{children}</svg>
);

function NavLink({ href, active, icon, label, children }: { href: string; active: boolean; icon: ReactNode; label: string; children?: ReactNode }) {
  return (
    <a href={href} className={'nav' + (active ? ' active' : '')} style={{ textDecoration: 'none' }} aria-current={active ? 'page' : undefined}>
      <Icon>{icon}</Icon>
      <span style={{ flexGrow: 1 }}>{label}</span>
      {children}
    </a>
  );
}

export function Sidebar({ section, sessionId, homeCount, usage, awake, update, onSearch }: {
  section: Section | null; sessionId?: number | null; homeCount: number; usage: AppState['usage'] | undefined; awake: AppState['awake']; update: AppState['update']; onSearch: () => void;
}) {
  const { terminals } = useTerminals();
  const mine = (terminals ?? []).filter(listed);
  const count = (review: boolean, g: string) => mine.filter((t) => isReview(t) === review && sessionState(t).group === g).length;
  const badges = (review: boolean) => {
    const working = count(review, 'working');
    const needs = count(review, 'needs');
    return <>
      {working > 0 && <span className="dot" style={{ background: 'var(--accent)' }} title={`${working} working`} aria-label={`${working} working`} />}
      {needs > 0 && <span className="oc-count warn" title={`${needs} waiting for your OK`}>{needs}</span>}
    </>;
  };
  const dev = terminals?.find((t) => t.pinned);
  const pins = starred(terminals).filter((t) => !t.done);

  return (
    <nav aria-label="Main" className="oc-side">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 6px', height: 28, flex: 'none' }}>
        <span style={{ width: 22, height: 22, borderRadius: 6, background: 'var(--t1)', color: 'var(--bg)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></svg>
        </span>
        <span style={{ fontSize: 14, lineHeight: '20px', fontWeight: 600 }}>Workstation</span>
      </div>

      <button className="oc-search" onClick={onSearch} title="Search issues, sessions, data and the Guide">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        <span style={{ flexGrow: 1, textAlign: 'left' }}>Search or jump</span>
        <span className="kbd" style={{ background: 'transparent' }}>⌘K</span>
      </button>

      <div className="oc-side-scroll">
        <div className="oc-side-group">
          <NavLink href="#/" active={section === 'home'} label="Home" icon={<path d="M4 11.5 12 5l8 6.5V20H4z" />}>
            {homeCount > 0 && <span className="oc-count warn" title={`${homeCount} need${homeCount === 1 ? 's' : ''} you`}>{homeCount}</span>}
          </NavLink>
          <NavLink href="#/issues" active={section === 'issues'} label="Issues" icon={<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>} />
        </div>

        <div className="oc-side-group">
          <span className="label">Sessions</span>
          <NavLink href="#/sessions" active={section === 'sessions' && !pins.some((t) => t.id === sessionId)} label="Tasks" icon={<path d="m5 8 4 4-4 4M12 17h7" />}>{badges(false)}</NavLink>
          {pins.map((t) => (
            <a key={t.id} href={sessionHref(t)} className={'nav oc-pin' + (sessionId === t.id ? ' active' : '')} title={t.name} aria-current={sessionId === t.id ? 'page' : undefined}>
              <span className="dot" style={{ background: sessionState(t).color }} />
              <span style={{ flexGrow: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{taskName(t)}</span>
              {sessionState(t).group === 'needs' && <span className="dot" style={{ background: 'var(--warn)' }} aria-label="waiting for your OK" />}
            </a>
          ))}
          <NavLink href="#/reviews" active={section === 'reviews'} label="Reviews" icon={<><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>}>{badges(true)}</NavLink>
        </div>

        <div className="oc-side-group">
          <NavLink href="#/prs" active={section === 'prs'} label="My PRs"
            icon={<><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-4m0 0 2.5-2.5M11 6l2.5 2.5" /></>} />
          <NavLink href="#/notes" active={section === 'notes'} label="Notes" icon={<><path d="M6 3h9l4 4v14H6z" /><path d="M9 12h7M9 16h5" /></>} />
          <NavLink href="#/knowledge" active={section === 'knowledge'} label="Atlas" icon={<><circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M8.3 11l7.4-3.8M8.3 13l7.4 3.8" /></>} />
          <NavLink href="#/machine" active={section === 'machine'} label="Machine" icon={<><rect x="3" y="5" width="18" height="12" rx="2" /><path d="M8 21h8M12 17v4" /></>} />
          <NavLink href="#/data" active={section === 'data'} label="Data"
            icon={<><ellipse cx="12" cy="6" rx="7" ry="3" /><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" /></>} />
        </div>

        <div className="oc-side-group">
          <NavLink href="#/dev" active={section === 'dev'} label="Maintainer"
            icon={<><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="m7 10 3 2-3 2M12.5 15H17" /></>}>
            {dev && <span className="dot" style={{ background: STATUS_COLOR[dev.status] }} title={STATUS_LABEL[dev.status]} aria-label={STATUS_LABEL[dev.status]} />}
          </NavLink>
        </div>
      </div>

      <div className="oc-foot">
        <div className="oc-foot-links">
          <a href="#/setup" className={'oc-foot-link' + (section === 'setup' ? ' active' : '')}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" /></svg>
            Setup
          </a>
        </div>
        <UpdateButton update={update} />
        {awake?.on && (
          <a href="#/machine" className="oc-awake" title="Lid-close sleep is off: the Mac stays awake, even on battery. Turn it off on Machine.">
            <span className="oc-awake-dot" />Mac kept awake{awake.since ? ` · ${age(awake.since)}` : ''}
          </a>
        )}
        <UsageButton usage={usage} />
      </div>
    </nav>
  );
}
