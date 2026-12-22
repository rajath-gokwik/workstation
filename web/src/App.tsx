import { useAppBadge } from './shell/appMode.ts';
import { toast } from './terminals/toast.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, subscribe } from './api.ts';
import { cachedContent, loadContent } from './guide/data.ts';
import { explainHref } from './guide/explain.ts';
import { GuidePage } from './guide/GuidePage.tsx';
import { PageBoundary } from './shell/PageBoundary.tsx';
import { useDataPalette, useSources } from './data/DataNav.tsx';
import { DataView } from './data/DataView.tsx';
import { IssuePage } from './IssuePage.tsx';
import { IssuesList } from './IssuesList.tsx';
import { PrsPage } from './PrsPage.tsx';
import { useFeedbackPalette } from './feedback/FeedbackNav.tsx';
import { FeedbackItemPage } from './feedback/FeedbackPage.tsx';
import { HomePage, useHome } from './home/HomePage.tsx';
import { MachinePage } from './machine/MachinePage.tsx';
import { AtlasPage } from './atlas/AtlasPage.tsx';
import { SetupPage } from './setup/SetupPage.tsx';
import { MaintainerPage } from './maintainer/MaintainerPage.tsx';
import { NotesPage, useNotesShortcut } from './notes/NotesPage.tsx';
import { ReportButton } from './feedback/ReportButton.tsx';
import { Palette } from './palette/Palette.tsx';
import { registerPaletteSource } from './palette/registry.ts';
import { SessionPage, SessionTitle } from './sessions/SessionPage.tsx';
import { SessionsPalette } from './sessions/SessionsNav.tsx';
import { useTerminals } from './terminals/store.ts';
import { MachineChip } from './shell/MachineChip.tsx';
import { Sidebar, type Section } from './shell/Sidebar.tsx';
import type { AppState, IssueSummary } from './types.ts';
import { go, hhmm, SOURCE_HOME } from './ui.tsx';
import { openImport, RefreshButton, refreshSources } from './RefreshButton.tsx';
import { JiraImport, openAddJira } from './JiraImportDialog.tsx';
import { parseRoute, type Route } from './route.ts';
import { REFRESH_SOURCES } from './display.ts';
import { applyTeamUi } from './team.ts';

/** The URL's page; an unknown hash goes back to #/ so the URL always names the page shown (#85). */
function parseHash(): Route {
  const r = parseRoute(location.hash);
  if (r) return r;
  history.replaceState(null, '', '#/');
  return { view: 'home' };
}

const SECTION: Record<Route['view'], Section> = { home: 'home', notes: 'notes', knowledge: 'knowledge', machine: 'machine', setup: 'setup', list: 'issues', issue: 'issues', session: 'sessions', dev: 'dev', prs: 'prs', data: 'data', guide: 'guide' };


function useDebounced(fn: () => void, ms: number) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => latest.current(), ms);
  }, [ms]);
}

export function App() {
  const [route, setRoute] = useState<Route>(parseHash);
  const [state, setState] = useState<AppState | null>(null);
  const [issues, setIssues] = useState<IssueSummary[]>([]);
  const [palette, setPalette] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dataTitle, setDataTitle] = useState('Data');
  const { terminals } = useTerminals();
  const sources = useSources();
  useDataPalette(sources.data);
  useFeedbackPalette();
  useNotesShortcut();
  const home = useHome();
  useAppBadge(home?.rows);

  const loadState = useCallback(() => api<AppState>('GET', '/api/state').then((x) => { applyTeamUi(x); setState(x); setError(null); }, (e) => setError(e.message)), []);
  const loadIssues = useCallback(() => api<IssueSummary[]>('GET', '/api/issues').then(setIssues, () => {}), []);
  const issuesSoon = useDebounced(loadIssues, 150);
  const stateSoon = useDebounced(loadState, 150);

  useEffect(() => { void loadState(); void loadIssues(); }, [loadState, loadIssues]);
  // Which pages get used: a signal for the PM agent.
  useEffect(() => { window.scrollTo(0, 0); }, [route.view]); // a new page opens at its top, not at the last page's scroll (PM #22)
  useEffect(() => { void api('POST', '/api/views', { view: route.view === 'session' && route.kind === 'review' ? 'reviews' : route.view }).catch(() => {}); }, [route.view, route.view === 'session' && route.kind]);
  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => subscribe((e) => {
    if (e.type === 'issue') issuesSoon();
    if (e.type === 'status') stateSoon();
  }), [issuesSoon, stateSoon]);
  useEffect(() => { const t = setInterval(loadState, error ? 5_000 : 60_000); return () => clearInterval(t); }, [loadState, error]);

  // ⌘K anywhere: the command palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => { void loadContent().catch(() => {}); }, []);

  const toggleWatcher = async () => {
    if (!state) return;
    await api('POST', '/api/watcher', { on: !state.watcher.on }).catch((e) => toast(e.message, 'danger'));
    void loadState();
  };
  const refresh = async (sources?: string[]) => {
    await refreshSources(sources).catch((e) => toast(e.message, 'danger'));
    void loadState();
  };

  const latest = useRef({ state, issues });
  latest.current = { state, issues };
  const fns = useRef<{ refresh: (sources?: string[]) => Promise<void>; toggleWatcher: () => Promise<void>; recheck: () => Promise<void> } | null>(null);
  useEffect(() => registerPaletteSource('core', () => {
    const { state: st, issues: is } = latest.current;
    const guide = cachedContent();
    return [
      { id: 'a:home', group: 'Actions', title: 'Go to Home', keywords: 'needs you inbox', run: () => go('/') },
      { id: 'a:issues', group: 'Actions', title: 'Go to Issues', keywords: 'board', run: () => go('/issues') },
      { id: 'a:machine', group: 'Actions', title: 'Open Machine', keywords: 'memory freeze swap', run: () => go('/machine') },
      { id: 'a:setup', group: 'Actions', title: 'Open Setup', keywords: 'install team plugin identity config', run: () => go('/setup') },
      { id: 'a:refresh', group: 'Actions', title: 'Refresh — check Jira and Slack once', keywords: 'collector tick', run: () => fns.current?.refresh() },
      { id: 'a:add-jira', group: 'Actions', title: 'Add a Jira ticket', sub: 'One ticket as an issue; its session starts', keywords: 'jira ticket import add checkout key', run: openAddJira },
      { id: 'a:import', group: 'Actions', title: 'Import issues from a GitHub link', keywords: 'github issues import link security', run: () => openImport() },
      ...REFRESH_SOURCES.map((x) => ({ id: `a:refresh:${x.id}`, group: 'Actions' as const, title: `Refresh ${x.name} only`, keywords: `collector tick check ${x.id}`, run: () => fns.current?.refresh([x.id]) })),
      { id: 'a:watcher', group: 'Actions', title: st?.watcher.on ? 'Turn the watcher off' : 'Turn the watcher on', keywords: 'toggle watch', run: () => fns.current?.toggleWatcher() },
      { id: 'a:policy', group: 'Actions', title: 'Re-run the tool check', keywords: 'policy inventory', run: () => fns.current?.recheck() },
      { id: 'a:guide', group: 'Actions', title: 'Open the Guide', keywords: 'help docs how', run: () => go('/guide') },
      ...is.map((i) => ({ id: `i:${i.id}`, group: 'Issues' as const, title: `${i.key} · ${i.title}`, sub: `${i.state.replace('_', ' ')}${i.merchant ? ` · ${i.merchant}` : ''}${i.ai_title ? ` · ${i.ai_title}` : ''}`, keywords: `${i.external_id} ${i.merchant ?? ''} ${i.ai_title ?? ''}`, run: () => go(`/issues/${i.parent_id ?? i.id}`) })),
      ...is.filter((i) => i.url && /^https:\/\//.test(i.url)).map((i) => ({ id: `o:${i.id}`, group: 'Issues' as const, title: `Open ${i.key} in ${SOURCE_HOME[i.source]}`, sub: i.title, keywords: `${i.external_id} open`, run: () => { window.open(i.url!, '_blank', 'noopener'); } })),
      ...(guide ? [
        ...guide.flows.map((f) => ({ id: `g:f:${f.id}`, group: 'Guide' as const, title: `Flow: ${f.name}`, sub: f.sub, keywords: f.summary.slice(0, 200), run: () => go(`/guide/flows/${f.id}`) })),
        ...guide.docs.filter((d) => d.section !== 'overview').flatMap((d) => d.items.map((it) => ({ id: `g:${d.section}:${it.id}`, group: 'Guide' as const, title: it.title, sub: d.title, keywords: (it.meta.keys ?? []).map((k) => guide.messages[k]?.text ?? '').join(' '), run: () => go(`/guide/${d.section}/${it.id}`) }))),
        ...[['overview', 'How it works'], ['states', 'Issue states']].map(([sct, name]) => ({ id: `g:s:${sct}`, group: 'Guide' as const, title: `Guide: ${name}`, run: () => go(`/guide/${sct}`) })),
      ] : []),
    ];
  }), []); // eslint-disable-line react-hooks/exhaustive-deps

  const on = !!state?.watcher.on;
  // "Synced" = when all three last synced (the oldest source); a Refresh of one source doesn't move it alone.
  const syncedAt = REFRESH_SOURCES.map((x) => state?.cursors.find((c) => c.source === x.id)?.last_success_at ?? null);
  const synced = syncedAt.every(Boolean) ? (syncedAt as string[]).sort()[0] : null;
  const currentIssue = route.view === 'issue' ? issues.find((i) => i.id === route.id) : undefined;
  const pageTitle = route.view === 'guide' ? 'Guide' : route.view === 'data' ? dataTitle : 'Issues';
  const explain = route.view === 'guide' ? null : explainHref(route.view === 'session' && route.kind === 'review' ? 'reviews' : route.view);

  // Maintainer is its own destination: an old #/sessions/<its id> link opens #/dev.
  const devId = terminals?.find((t) => t.pinned)?.id ?? null;
  useEffect(() => { if (route.view === 'session' && devId != null && route.id === devId) location.replace('#/dev'); }, [route, devId]);

  const banners: { text: string; tone: 'warn' | 'danger'; recheck?: boolean }[] = [];
  if (error) banners.push({ text: `Can't reach the Workstation server: ${error}`, tone: 'danger' });
  if (state?.policy.status === 'failed') banners.push({ text: `Tool check failed — ${state.policy.reason ?? 'unknown reason'}. The collector and executor are refused until the check passes.`, tone: 'danger', recheck: true });
  if (state?.policy.status === 'unknown') banners.push({ text: 'The tool check has not passed yet, so Claude runs are refused.', tone: 'warn', recheck: true });
  if (state?.policy.note) banners.push({ text: state.policy.note, tone: 'warn' });
  if (state?.policy.status === 'checking') banners.push({ text: 'Checking the tool inventory…', tone: 'warn' });
  if (state && state.team === null && route.view !== 'setup') banners.push({ text: 'No team plugin set up yet: open Setup to choose one.', tone: 'warn' });
  if (state?.watcher.banner) banners.push({ text: `Watcher paused: ${state.watcher.banner}`, tone: 'warn' });
  const recheck = async () => { await api('POST', '/api/policy/check').catch((e) => toast(e.message, 'danger')); void loadState(); };
  fns.current = { refresh, toggleWatcher, recheck };
  const issuePages = route.view === 'home' || route.view === 'list' || route.view === 'issue';

  return (
    <div className="oc-shell">
      <Sidebar section={route.view === 'session' && route.kind === 'review' ? 'reviews' : SECTION[route.view]} homeCount={home?.rows.length ?? 0}
        sessionId={route.view === 'session' ? route.id : null} usage={state?.usage} awake={state?.awake} update={state?.update} onSearch={() => setPalette(true)} />

      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <header className="oc-header" style={{ height: 52, padding: '0 20px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 12, boxSizing: 'border-box' }}>
          {route.view === 'issue' ? (
            <>
              <button onClick={() => go('/issues')} className="btn btn-ghost" style={{ padding: '0 8px', marginLeft: -8 }}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
                Issues
              </button>
              <span style={{ color: 'var(--line-strong)' }}>/</span>
              <span style={{ color: 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{currentIssue?.title ?? ''}</span>
            </>
          ) : (
            <h1 style={{ margin: 0, fontSize: 14, lineHeight: '20px', fontWeight: 600, letterSpacing: '-.012em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{route.view === 'session' ? <SessionTitle id={route.id} kind={route.kind} /> : route.view === 'dev' ? 'Maintainer' : route.view === 'prs' ? 'My PRs' : route.view === 'home' ? 'Home' : route.view === 'notes' ? 'Notes' : route.view === 'machine' ? 'Machine' : route.view === 'knowledge' ? 'Atlas' : route.view === 'setup' ? 'Setup' : pageTitle}</h1>
          )}
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
            {route.view !== 'machine' && <MachineChip />}
            {explain && <a href={explain} className="btn btn-ghost" style={{ textDecoration: 'none', height: 28, fontSize: 12, color: 'var(--t3)' }} title="How this page works, in the Guide">Explain this page</a>}
            {/* Refresh, Watcher and Synced are about Jira/Slack issues: only on Home and Issues (10 Dec). */}
            {issuePages && <>
            {synced && <span title={`${REFRESH_SOURCES.map((r) => r.name).join(', ')} all synced at ${hhmm(synced)} — the ▾ next to Refresh shows each one`} style={{ fontSize: 12, color: 'var(--t3)', marginRight: 4 }}>Synced {hhmm(synced)}</span>}
            <RefreshButton state={state} onDone={() => void loadState()} />
            <button onClick={toggleWatcher} role="switch" aria-checked={on} className="btn" disabled={!state}>
              <span style={{ width: 28, height: 16, borderRadius: 999, position: 'relative', display: 'inline-block', flex: 'none', transition: 'background .2s', background: on ? '#5BD49A' : '#34343C', boxShadow: on ? '0 0 12px rgba(91,212,154,.45)' : 'none' }}>
                <span style={{ position: 'absolute', top: 2, width: 12, height: 12, borderRadius: '50%', background: '#FFFFFF', transition: 'left .2s', boxShadow: '0 1px 2px rgba(0,0,0,.4)', left: on ? 14 : 2 }} />
              </span>
              {on ? 'Watching' : 'Watcher off'}
            </button>
            </>}
          </div>
        </header>
        {banners.map((b) => (
          <div key={b.text} role="status" style={{ padding: '10px 20px', borderBottom: '1px solid var(--line)', fontSize: 13, lineHeight: '20px', color: b.tone === 'danger' ? '#F59A9A' : 'var(--warn)', background: b.tone === 'danger' ? 'rgba(242,107,107,.06)' : 'rgba(240,179,90,.06)', display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ flex: 1 }}>{b.text}</span>
            {b.recheck && <button className="btn" style={{ height: 26, fontSize: 12 }} onClick={recheck}>Re-run tool check</button>}
          </div>
        ))}

        <PageBoundary resetKey={location.hash}>
        {route.view === 'list' && <IssuesList issues={issues} state={state} />}
        {route.view === 'issue' && <IssuePage key={route.id} id={route.id} executorLive={!!state?.executorLive} />}
        {route.view === 'data' && <DataView path={route.path} onTitle={setDataTitle} sources={sources.data} />}
        {route.view === 'guide' && <GuidePage parts={route.parts} />}
        {/* #100, 21 Dec: the Reviews queue and the Tasks page list the sessions, so a session page has no list on the left */}
        {route.view === 'session' && <SessionPage id={route.id} kind={route.kind} />}
        {route.view === 'home' && <HomePage data={home} />}
        {route.view === 'notes' && <NotesPage name={route.name} />}
        {route.view === 'knowledge' && <AtlasPage />}
        {route.view === 'machine' && <MachinePage awake={state?.awake} onAwake={() => void loadState()} />}
        {route.view === 'setup' && <SetupPage />}
        {route.view === 'dev' && route.feedback != null && <FeedbackItemPage key={route.feedback} id={route.feedback} />}
        {route.view === 'dev' && route.feedback == null && (devId != null ? <MaintainerPage devId={devId} update={state?.update} /> : <main style={{ padding: '40px 28px', color: 'var(--t3)', fontSize: 13 }}>{terminals ? 'The Maintainer session isn’t set up.' : 'Loading…'}</main>)}
        {route.view === 'prs' && <PrsPage only="mine" />}
        </PageBoundary>
      </div>
      <SessionsPalette />
      <JiraImport />
      <ReportButton />
      <Palette open={palette} onClose={() => setPalette(false)} />
    </div>
  );
}
