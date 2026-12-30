import { ExplorerApiError, explainRequestFailure } from './lib/api-error.js';
export { ExplorerApiError, explainRequestFailure };

export const isDemoMode = import.meta.env.VITE_DEMO === 'true';

// ─── Demo data loader (lazy, single import) ───

let demoMod = null;
async function demo() {
  if (!demoMod) demoMod = await import('./demo.js');
  return demoMod;
}

// ─── Core fetch — demo mode intercepts here ───

async function apiFetch(url, options = {}) {
  if (isDemoMode) return (await demo()).handleFetch(url);
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// Raw-URL request used by views that talk to the API directly (working
// memory). It exists so those views cross the SAME demo boundary as apiFetch:
// a component calling window.fetch itself bypasses the static layer entirely
// and 404s against the GH Pages host, which is exactly how the memory view
// came to be excluded from the demo in the first place.
export async function apiRequest(url, options = {}) {
  if (isDemoMode) return (await demo()).handleFetch(url);
  let res, body;
  try {
    res = await fetch(url, { ...options, cache: 'no-store' });
    // A proxy's HTML error page is not JSON; keep its status. A body cut off
    // mid-read is a connection failure, not an empty answer.
    body = await res.json().catch(error => { if (error?.name === 'SyntaxError') return {}; throw error; });
  } catch (error) {
    throw explainRequestFailure(error, options.signal);
  }
  if (!res.ok) {
    throw new ExplorerApiError(body.error || `Explorer connection failed (${res.status})`, {
      status: res.status,
      code: body.code,
    });
  }
  return body;
}

export function fetchTranscript(path, { signal } = {}) {
  return apiRequest(`/api/transcript?path=${encodeURIComponent(path)}`, { signal });
}

export function fetchTranscriptAnalysis(path, { signal } = {}) {
  return apiRequest(`/api/transcript/analysis?path=${encodeURIComponent(path)}`, { signal });
}

// ─── API functions (unchanged between live and demo) ───

export async function fetchEvents({ limit = 50, offset = 0, project = '' } = {}) {
  const params = new URLSearchParams({ limit, offset });
  if (project) params.set('project', project);
  return apiFetch(`/api/events?${params}`);
}

export async function searchEvents(query, { project = '', limit = 15, offset = 0 } = {}) {
  const params = new URLSearchParams({ q: query, limit, offset });
  if (project) params.set('project', project);
  return apiFetch(`/api/search?${params}`);
}

export async function autocomplete(prefix) {
  return apiFetch(`/api/autocomplete?prefix=${encodeURIComponent(prefix)}`);
}

export async function coterms(term) {
  return apiFetch(`/api/coterms?term=${encodeURIComponent(term)}`);
}

export async function fetchProjects() {
  const data = await apiFetch('/api/projects');
  return data.projects;
}

export async function fetchSessions({ days = 7 } = {}) {
  return apiFetch(`/api/sessions?days=${days}`);
}

export async function fetchInternals({ window = '30d', purpose = 'remember', refresh = false, signal } = {}) {
  if (isDemoMode) {
    throw new Error('Internals telemetry is not included in the static demo');
  }
  const params = new URLSearchParams({ window, purpose });
  if (refresh) params.set('refresh', '1');
  return apiFetch(`/api/internals?${params}`, { signal });
}

// Who started each recall call (you, the agent, or a hook), per agent and day.
// The server answers {status: 'scanning'} until it has read every transcript.
// Release-train state (docs/RELEASE_TRAINS.md). Without `repo`, the index of
// repositories that have a train.
export async function fetchTrains({ repo = '', signal } = {}) {
  if (isDemoMode) throw new Error('Release trains are not included in the static demo');
  return apiFetch(`/api/trains${repo ? `?${new URLSearchParams({ repo })}` : ''}`, { signal });
}

export async function fetchPlans({ repo = '', signal } = {}) {
  if (isDemoMode) throw new Error('Plans are not included in the static demo');
  return apiRequest(`/api/plans${repo ? `?${new URLSearchParams({ repo })}` : ''}`, { signal });
}

export async function fetchPlanDoc({ repo, item, slot, signal } = {}) {
  if (isDemoMode) throw new Error('Plan documents are not included in the static demo');
  return apiRequest(`/api/plans/doc?${new URLSearchParams({ repo, item, slot })}`, { signal });
}

export async function fetchInternalsOrigins({ window = '30d', signal } = {}) {
  if (isDemoMode) {
    throw new Error('Internals telemetry is not included in the static demo');
  }
  return apiFetch(`/api/internals/origins?${new URLSearchParams({ window })}`, { signal });
}

// Which working-memory comparison axes the running corpus can support. Live
// data can populate all of them; the static fixture says which ones it carries,
// so an axis that would read flat zero is never offered as if it had data.
export async function memoryAxes() {
  if (!isDemoMode) return [];
  return (await demo()).getMemoryAxes();
}

// Demo-only: get available queries for the picker UI
export async function getDemoQueries() {
  if (!isDemoMode) return null;
  return (await demo()).getQueries();
}
