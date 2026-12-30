import { useState, useCallback, useEffect, useRef } from 'react';
import Timeline from './components/Timeline';
import Search from './components/Search';
import SearchInput from './components/SearchInput';
import TranscriptViewer from './components/TranscriptViewer';
import Internals from './components/Internals';
import ReleaseTrains from './components/ReleaseTrains';
import TrainsStatusLink from './components/TrainsStatusLink';
import { isTrainsUrl, trainsHref, readTrainsRepo } from './components/release-trains-route.js';
import Plans from './components/Plans';
import PlansStatusLink from './components/PlansStatusLink';
import { isPlansUrl, plansHref, readPlansRoute } from './components/plans-route.js';
import WorkingMemory from './components/WorkingMemory';
import ImageWall from './components/ImageWall';
import SessionMap from './components/SessionMap';
import RouteErrorBoundary from './components/RouteErrorBoundary';
import { isDemoMode, getDemoQueries } from './api';
import { safeTranscriptReturn } from './components/transcript-navigation.js';
import { MAP_PATH } from './components/session-map.js';
import { workspaceHref, readWorkspaceRoute } from './hooks/useFocusWorkspace.js';

const BASE = import.meta.env.BASE_URL || '/';

function parseURL() {
  const url = new URL(window.location.href);
  const urlQuery = url.searchParams.get('q') || '';
  const urlTranscript = url.searchParams.get('transcript') || '';
  const urlUuid = url.searchParams.get('uuid') || '';
  const urlHighlight = url.searchParams.get('highlight') || '';

  const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');
  const sessionMatch = url.pathname.match(new RegExp(`^${base}/session/(.+)`));
  const isInternals = url.pathname === `${base}/internals` || url.pathname === `${base}/internals/`;
  const isMemory = /^\/memory\/?$/.test(url.pathname.slice(base.length));
  const isTimeline = /^\/timeline\/?$/.test(url.pathname.slice(base.length));
  const isImages = !isDemoMode && /^\/images\/?$/.test(url.pathname.slice(base.length));
  const isMap = !isDemoMode && MAP_PATH.test(url.pathname.slice(base.length));
  const isTrains = !isDemoMode && isTrainsUrl(url.pathname, url.search, base);
  const isPlans = !isDemoMode && isPlansUrl(url.pathname, url.search, base);
  const isLegacyTimeline = /^\/?$/.test(url.pathname.slice(base.length))
    && ['concurrent', 'sessions', 'chronological'].includes(url.searchParams.get('view'));
  const deepLinkTranscript = sessionMatch
    ? decodeURIComponent(sessionMatch[1])
    : urlTranscript;

  const urlProject = url.searchParams.get('project') || '';

  const tab = deepLinkTranscript ? 'transcript'
    : isMemory ? 'memory'
    : isTrains ? 'trains'
    : isPlans ? 'plans'
    : isInternals ? 'internals'
    : isImages ? 'images'
    : isMap ? 'flow'
    : isTimeline || isLegacyTimeline ? 'timeline'
    : (urlQuery || urlProject) ? 'search'
    : 'timeline';

  return { tab, query: urlQuery, transcript: deepLinkTranscript, uuid: urlUuid, highlight: urlHighlight };
}

const initial = parseURL();

export default function App() {
  const [tab, setTab] = useState(initial.tab);
  const [searchQuery, setSearchQuery] = useState(initial.query);
  const [demoQueries, setDemoQueries] = useState([]);
  // Mount each heavyweight view on first use, then keep it alive so returning
  // to a tab preserves its scroll and filter state. Direct /internals loads no
  // timeline or search data until the user asks for those views.
  const mountedTabs = useRef(new Set([initial.tab]));
  mountedTabs.current.add(tab);

  useEffect(() => {
    if (isDemoMode) getDemoQueries().then(q => setDemoQueries(q || []));
  }, []);
  const [transcript, setTranscript] = useState({
    path: initial.transcript,
    uuid: initial.uuid,
    highlight: initial.highlight,
  });

  // Browser back/forward — use state object to know which tab to restore
  useEffect(() => {
    // Replace initial entry with state
    window.history.replaceState({ ...window.history.state, tab: initial.tab }, '');

    const onPopState = (e) => {
      const state = parseURL();
      setTab(e.state?.tab === 'search' && state.tab === 'timeline' ? 'search' : state.tab);
      if (state.tab === 'search') setSearchQuery(state.query);
      setTranscript({ path: state.transcript, uuid: state.uuid, highlight: state.highlight });
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleTabClick = useCallback((t) => {
    setTab(t);
    let nextURL = BASE;
    if (t === 'internals') nextURL = `${BASE}internals`;
    if (t === 'trains') nextURL = trainsHref(readTrainsRepo(window.location.search), BASE);
    if (t === 'plans') nextURL = plansHref(readPlansRoute(window.location.search), BASE);
    if (t === 'images') nextURL = `${BASE}images`;
    // The map restores its own session, station and moment into the address when it is shown again.
    if (t === 'flow') nextURL = `${BASE}flow`;
    if (t === 'memory' || t === 'timeline') {
      const origin = tab === 'transcript' && safeTranscriptReturn(new URLSearchParams(window.location.search).get('return'), BASE);
      const route = origin ? readWorkspaceRoute(new URL(origin, window.location.origin).search) : readWorkspaceRoute();
      nextURL = ['memory', 'timeline'].includes(tab) || origin ? workspaceHref(route, t) : `${BASE}${t}`;
    }
    if (t === 'search' && searchQuery.trim()) nextURL = `${BASE}?q=${encodeURIComponent(searchQuery.trim())}`;
    window.history.pushState({ tab: t }, '', nextURL);
    window.dispatchEvent(new PopStateEvent('popstate', { state: { tab: t } }));
  }, [searchQuery, tab]);

  // When typing in search, auto-switch to search tab
  const handleSearchInput = useCallback((value) => {
    setSearchQuery(value);
    if (value.trim() && tab !== 'search') {
      setTab('search');
      if (tab !== 'search') {
        window.history.pushState({ tab: 'search' }, '', `${BASE}?q=${encodeURIComponent(value.trim())}`);
      }
    }
  }, [tab]);

  const openTranscript = useCallback((path, uuid, highlight = '', blockId = '') => {
    // Push current tab state first so back returns here
    window.history.replaceState({ ...window.history.state, tab }, '', window.location.href);
    // Then push transcript
    const transcriptState = { path, uuid, highlight };
    setTranscript(transcriptState);
    setTab('transcript');
    const params = new URLSearchParams();
    params.set('reader', 'conversation');
    params.set('return', window.location.pathname + window.location.search);
    if (uuid) params.set('uuid', uuid);
    if (blockId) params.set('block', blockId);
    if (highlight) params.set('highlight', highlight);
    const qs = params.toString();
    window.history.pushState(
      { tab: 'transcript', transcript: transcriptState, transcriptOrigin: true },
      '',
      `${BASE}session/${encodeURIComponent(path)}${qs ? '?' + qs : ''}`
    );
  }, [tab]);

  const closeTranscript = useCallback(() => {
    if (window.history.state?.transcriptOrigin) { window.history.back(); return; }
    const destination = safeTranscriptReturn(new URLSearchParams(window.location.search).get('return'), BASE) || `${BASE}timeline`;
    window.history.pushState({}, '', destination);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, []);

  return (
    <div className="h-screen flex flex-col">
      {isDemoMode && (
        <div className="bg-indigo-900/50 border-b border-indigo-700 px-4 py-1.5 text-xs text-indigo-200 flex items-center gap-3">
          <span>Live demo — test set from building Session Cartographer with Claude Code.</span>
          <a href="https://github.com/andyed/session-cartographer" className="underline hover:text-white" target="_blank" rel="noopener">GitHub</a>
          {demoQueries.length > 0 && (
            <>
              <span className="text-indigo-200 ml-2">Try:</span>
              {demoQueries.map(q => (
                <button
                  key={q.id}
                  onClick={() => { handleSearchInput(q.query); }}
                  className="px-2 py-0.5 rounded bg-indigo-800/60 hover:bg-indigo-800 text-indigo-100 hover:text-white"
                >
                  {q.query}
                </button>
              ))}
            </>
          )}
        </div>
      )}
      <header className="flex flex-col border-b border-gray-800 flex-shrink-0">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 sm:gap-3 px-4 py-2">
          {/* Search input with autocomplete — flush left */}
          {/* Memory owns its local find control; other routes keep global search. */}
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {['memory', 'timeline', 'transcript', 'images', 'flow', 'trains', 'plans'].includes(tab) ? <span className="flex-1 text-base font-medium text-gray-200">Session Cartographer</span> : <SearchInput value={searchQuery} onChange={handleSearchInput} autoFocus />}
            {/* The release train's verdict sits beside the title, not in the nav: a seventh nav item wraps
                the tabs to two rows at 360 px (Andy, 2026-12-20: "Deep link only"; 2026-12-21: "need a high
                level visual indication too"). Plans sits right beside it under the same rule. */}
            {!isDemoMode && (
              <TrainsStatusLink current={tab === 'trains'} onOpen={(repo) => {
                // Open that repository's train: the address first, then the same popstate
                // path a back/forward takes, so this view and the trains view both read it.
                window.history.pushState({ tab: 'trains' }, '', trainsHref(repo, BASE));
                window.dispatchEvent(new PopStateEvent('popstate', { state: { tab: 'trains' } }));
              }} />
            )}
            {!isDemoMode && (
              <PlansStatusLink current={tab === 'plans'} onOpen={() => {
                window.history.pushState({ tab: 'plans' }, '', plansHref({}, BASE));
                window.dispatchEvent(new PopStateEvent('popstate', { state: { tab: 'plans' } }));
              }} />
            )}
          </div>

          {/* Nav — flush right */}
          <div className="flex items-center justify-between sm:justify-start gap-3 flex-shrink-0">
            {/* Six tabs fit one row at 360 px; the release train's status dot lives beside the title. */}
            <nav aria-label="Explorer views" className="flex w-full flex-wrap gap-px sm:w-auto sm:gap-1">
              {['memory', 'timeline', 'search', ...(isDemoMode ? [] : ['images', 'flow', 'internals'])].map(t => (
                <button
                  key={t}
                  onClick={() => handleTabClick(t)}
                  className={`grow sm:grow-0 px-0 sm:px-3 min-h-11 min-w-11 text-sm sm:text-base rounded ${
                    tab === t
                      ? 'bg-gray-700 text-gray-200'
                      : 'text-gray-300 hover:text-gray-100'
                  }`}
                >
                  {t}
                </button>
              ))}
              {tab === 'transcript' && (
                <span className="px-3 py-2 text-sm rounded bg-gray-700 text-gray-200">
                  transcript
                </span>
              )}
            </nav>
            <span className="hidden sm:inline text-xs text-gray-600 font-mono" data-contrast-exempt="monogram">SC</span>
          </div>
        </div>
        {isDemoMode && !searchQuery && tab !== 'transcript' && tab !== 'memory' && (
          <div className="flex items-center gap-2 px-4 pb-2 flex-wrap">
            <span className="text-[10px] text-muted uppercase tracking-wider">Try:</span>
            {[
              'diff shape',
              'facets',
              'concurrent timeline',
              'fisheye autocomplete',
            ].map(q => (
              <button
                key={q}
                onClick={() => handleSearchInput(q)}
                className="px-2 py-0.5 text-[11px] rounded bg-gray-800/80 border border-gray-700/50 text-gray-300 hover:text-gray-200 hover:bg-gray-700 transition-colors"
              >
                {q}
              </button>
            ))}
          </div>
        )}
      </header>

      <main className="flex-1 overflow-hidden relative">
        {mountedTabs.current.has('memory') && (
          <div className={`absolute inset-0 ${tab === 'memory' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Memory" resetKey={tab} onLeave={() => handleTabClick('timeline')}>
              <WorkingMemory isActive={tab === 'memory'} />
            </RouteErrorBoundary>
          </div>
        )}
        {mountedTabs.current.has('timeline') && (
          <div className={`absolute inset-0 ${tab === 'timeline' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Timeline" resetKey={tab}>
              <Timeline onOpenTranscript={openTranscript} isActive={tab === 'timeline'} />
            </RouteErrorBoundary>
          </div>
        )}
        {mountedTabs.current.has('search') && (
          <div className={`absolute inset-0 ${tab === 'search' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Search" resetKey={`${tab}:${searchQuery}`} onLeave={() => handleTabClick('timeline')}>
              <Search query={searchQuery} onOpenTranscript={openTranscript} isActive={tab === 'search'} />
            </RouteErrorBoundary>
          </div>
        )}
        {mountedTabs.current.has('images') && (
          <div className={`absolute inset-0 ${tab === 'images' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Images" resetKey={tab} onLeave={() => handleTabClick('timeline')}>
              <ImageWall isActive={tab === 'images'} />
            </RouteErrorBoundary>
          </div>
        )}
        {mountedTabs.current.has('flow') && (
          <div className={`absolute inset-0 ${tab === 'flow' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Map" resetKey={tab} onLeave={() => handleTabClick('timeline')}>
              <SessionMap onOpenTranscript={openTranscript} isActive={tab === 'flow'} />
            </RouteErrorBoundary>
          </div>
        )}
        {mountedTabs.current.has('trains') && (
          <div className={`absolute inset-0 ${tab === 'trains' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Release trains" resetKey={tab} onLeave={() => handleTabClick('timeline')}>
              <ReleaseTrains isActive={tab === 'trains'} />
            </RouteErrorBoundary>
          </div>
        )}
        {!isDemoMode && mountedTabs.current.has('plans') && (
          <div className={`absolute inset-0 ${tab === 'plans' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Plans" resetKey={tab} onLeave={() => handleTabClick('timeline')}>
              <Plans isActive={tab === 'plans'} />
            </RouteErrorBoundary>
          </div>
        )}
        {mountedTabs.current.has('internals') && (
          <div className={`absolute inset-0 ${tab === 'internals' ? '' : 'hidden'}`}>
            <RouteErrorBoundary name="Internals" resetKey={tab} onLeave={() => handleTabClick('timeline')}>
              <Internals isActive={tab === 'internals'} />
            </RouteErrorBoundary>
          </div>
        )}
        {tab === 'transcript' && (
          <RouteErrorBoundary name="Transcript" resetKey={transcript.path} onLeave={closeTranscript}>
            <TranscriptViewer
              key={transcript.path}
              transcriptPath={transcript.path}
              targetUuid={transcript.uuid}
              initialHighlight={transcript.highlight}
              onClose={closeTranscript}
            />
          </RouteErrorBoundary>
        )}
      </main>
    </div>
  );
}
