// Release-train state, read from a repository's own files and projected into
// the contract docs/RELEASE_TRAINS.md defines (`carto.release-train/1`).
//
// Read-only by design: the train's directories belong to the train script
// (mavericks scripts/train.sh). Nothing here creates, moves or rewrites a file
// under them. The only "signal" sent is signal 0, which tests whether a pid is
// alive and delivers nothing.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isResolved } from '../../scripts/sentinels.js';
import { loadProjectRoadmap } from '../../scripts/roadmap-source.js';

const execFileAsync = promisify(execFile);

export const TRAIN_CONTRACT = 'carto.release-train/1';
const HISTORY_LIMIT = 40;
// Health: how long staging may sit unchanged while work waits before the view
// calls the train unhealthy. Two gates and a margin; a gate runs 40 to 55 min.
export const STALE_STAGING_MS = 2 * 60 * 60 * 1000;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const LOG_TAIL_LINES = 14;
const REPO_NAME = /^[\w.-]{1,128}$/;
// The gate script's own word for a fail-fast cancel (chore/train-fail-fast).
const SKIP = 'skip';

const readText = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const readJson = (file) => { const text = readText(file); if (text === null) return null; try { return JSON.parse(text); } catch { return null; } };
const isDir = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };
const str = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const ms = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };

/** Is a pid alive? Signal 0 checks without delivering anything. */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  try { process.kill(n, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** `release/train-20261220-120859` names its own UTC start. */
export function candidateStartMs(candidate) {
  const m = /train-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(str(candidate));
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isFinite(t) ? t : null;
}

const members = (value) => (Array.isArray(value) ? value.map(str) : str(value).split(/\s+/)).filter(Boolean);
// `ready --with a,b`: the tests a session named for its branch, comma-separated.
const withList = (value) => [...new Set((Array.isArray(value) ? value.map(str) : str(value).split(/[,\s]+/)).filter(Boolean))];
const SESSION_ID = /^[\w-]{1,256}$/;
const sessionId = (id) => typeof id === 'string' && isResolved(id) && SESSION_ID.test(id) ? id : null;

/** Repositories under `root` whose main checkout holds a train directory. */
export function discoverTrainRepos(root) {
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const repos = [];
  for (const name of names) {
    if (!REPO_NAME.test(name) || name.startsWith('.')) continue;
    const dir = path.join(root, name);
    // A worktree's .git is a file; its train lives in the main checkout's.
    if (isDir(path.join(dir, '.git', 'release-train'))) repos.push({ repo: name, path: dir });
  }
  return repos.sort((a, b) => a.repo.localeCompare(b.repo));
}

function entries(trainDir, bucket) {
  const dir = path.join(trainDir, bucket);
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const list = [];
  for (const file of files) {
    const raw = readJson(path.join(dir, file));
    if (!raw || typeof raw !== 'object') continue;
    list.push(normalizeEntry(raw, bucket));
  }
  // Queue order is boarding order: oldest `at` first. Held and done: newest first.
  const key = (e) => ms(e.heldAt || e.stagedAt || e.landedAt || e.at) ?? 0;
  return bucket === 'queue' || bucket === 'riding'
    ? list.sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0))
    : list.sort((a, b) => key(b) - key(a));
}

/** One branch's entry. Fields the train has not written yet stay null. */
export function normalizeEntry(raw, bucket) {
  const check = str(raw.check) || null;
  return {
    bucket,
    branch: str(raw.branch),
    head: str(raw.head) || null,
    note: str(raw.note) || null,
    session: sessionId(raw.session),
    at: str(raw.at) || null,
    // Tests the session named with `ready --with`; the train runs every
    // rider's before it stages. Empty on trains that have no such option.
    with: withList(raw.with),
    // Pre-boarding check (chore/train-fail-fast). Absent on older trains.
    check,
    checkReason: str(raw.checkReason) || null,
    checkLog: str(raw.checkLog) || null,
    checkedAt: str(raw.checkedAt) || null,
    // A `running` check whose process has gone is what the train itself calls
    // an error at boarding time; say so while queued, never after boarding.
    checkAlive: bucket === 'queue' && check === 'running' ? pidAlive(raw.checkPid) : null,
    reason: str(raw.reason) || null,
    heldAt: str(raw.heldAt) || null,
    // After a red gate the train splits its riders into smaller trains
    // (`batch`), leaves a rider queued while main and staging conflict
    // (`waiting`), and counts gates that could not run (`gateTries`).
    batch: str(raw.batch) || null,
    batchReason: str(raw.batchReason) || null,
    waiting: str(raw.waiting) || null,
    gateTries: Number.isInteger(Number(raw.gateTries)) && Number(raw.gateTries) > 0 ? Number(raw.gateTries) : null,
    // Trains whose staging checks (build, smoke, --with) could not run for it.
    stageTries: Number.isInteger(Number(raw.stageTries)) && Number(raw.stageTries) > 0 ? Number(raw.stageTries) : null,
    alsoRiding: false,
    candidate: str(raw.candidate) || null,
    candidateCommit: str(raw.candidateCommit) || null,
    stagedAt: str(raw.stagedAt) || null,
    // A docs-only branch lands on the main branch without a train: `done/`
    // holds it with state `landed`, the main branch as its candidate, and no
    // stagedAt, because staging did not change.
    state: str(raw.state) || null,
    landedAt: str(raw.landedAt) || null,
    roadmapItems: [],
    roadmapLocales: {},
  };
}

/** The current train's section of train.log: from its `== <candidate>` line on. */
function logSection(logText, candidate) {
  if (!logText) return [];
  const lines = logText.split('\n');
  let start = -1;
  if (candidate) {
    for (let i = lines.length - 1; i >= 0; i -= 1) if (lines[i].startsWith(`== ${candidate}`)) { start = i; break; }
  }
  if (start < 0) return [];
  const next = lines.findIndex((line, i) => i > start && line.startsWith('== '));
  return lines.slice(start, next < 0 ? undefined : next);
}

/** What staging serves, from the last `staged <sha> -> <url>` line. */
function stagingFromLog(logText) {
  if (!logText) return { url: null };
  const re = /^staged ([0-9a-f]{7,40}) -> (https?:\/\/\S+)/gm;
  let m; let last = null;
  while ((m = re.exec(logText))) last = m;
  if (!last) return { url: null };
  // Do not hand a malformed log URL to the view's build.json link.
  try { return { url: new URL(last[2]).href, loggedCommit: last[1] }; }
  catch { return { url: null, loggedCommit: last[1] }; }
}

function tempRoots() {
  const roots = new Set();
  if (process.env.TMPDIR) roots.add(process.env.TMPDIR);
  roots.add(os.tmpdir());
  if (process.platform === 'darwin') {
    try { roots.add(execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 1000 }).trim()); } catch {}
  }
  roots.add('/tmp');
  return [...roots].filter(Boolean);
}
let cachedTempRoots = null;

/**
 * Live progress of the gate the current train is running. gate.sh names its
 * BIGFU group `mav-<short>-<pid>-<suffix>` after its mktemp dir
 * `mav-gate.<suffix>`; the dir holds `plan` (play host, lanes, unit host, then
 * one scenario per line), `sc-<name>.tsv` per finished scenario and unit.log.
 */
export function liveGate(section, { roots, group } = {}) {
  // `group` is the run group gate.sh recorded in its own lock. It is the
  // fallback when the conductor's output is not in train.log (a conductor
  // started in a terminal logs there instead).
  let suffix = /^mav-[0-9a-f]+-\d+-([A-Za-z0-9]+)$/.exec(str(group))?.[1] || null;
  const localFallbacks = [];
  for (const line of section) {
    const m = /group mav-[0-9a-f]+-\d+-([A-Za-z0-9]+)\b/.exec(line);
    if (m) suffix = m[1];
    const fb = /^\s+([\w-]+): BIGFU did not run it\b/.exec(line);
    if (fb && !localFallbacks.includes(fb[1])) localFallbacks.push(fb[1]);
  }
  if (!suffix) return null;
  const searchRoots = roots || (cachedTempRoots ||= tempRoots());
  const dir = searchRoots.map((r) => path.join(r, `mav-gate.${suffix}`)).find(isDir);
  if (!dir) return { found: false, localFallbacks };
  const plan = (readText(path.join(dir, 'plan')) || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const playHost = plan[0] || null;
  const scenarios = plan.slice(3).filter((name) => /^[\w.-]+$/.test(name));
  const results = [];
  for (const name of scenarios) {
    const row = readText(path.join(dir, `sc-${name}.tsv`));
    const parsed = row === null ? { name, state: 'pending' } : parseScenarioRow(row.trim(), name);
    if (localFallbacks.includes(parsed.name) || (playHost === 'bigfu' && parsed.host && parsed.host !== 'bigfu' && parsed.host !== 'none')) {
      parsed.fallback = true;
      if (!localFallbacks.includes(parsed.name)) localFallbacks.push(parsed.name);
    }
    results.push(parsed);
  }
  let claimed = [];
  try { claimed = fs.readdirSync(dir).filter((f) => f.startsWith('claimed-')).map((f) => f.replace(/^claimed-\d+-\d+-/, '')); } catch {}
  for (const r of results) if (r.state === 'pending' && claimed.includes(r.name)) r.state = 'running';
  return {
    found: true,
    playHost,
    lanes: Number(plan[1]) || null,
    unitHost: plan[2] || null,
    unit: unitSummary(readText(path.join(dir, 'unit.log'))),
    cancelled: fs.existsSync(path.join(dir, 'cancelled')),
    localFallbacks,
    scenarios: results,
    counts: countScenarios(results),
  };
}

/** One `name attempts exit host` row of scenarios.tsv. */
export function parseScenarioRow(row, fallbackName = '') {
  const [name, attempts, exit, host] = row.split('\t');
  const state = exit === SKIP ? 'skipped' : exit === '0' ? (Number(attempts) > 1 ? 'passed-retry' : 'passed') : 'failed';
  return { name: name || fallbackName, attempts: Number(attempts) || 0, exit: exit ?? null, host: host || null, state };
}

function countScenarios(results) {
  const c = { total: results.length, passed: 0, failed: 0, skipped: 0, running: 0, pending: 0, retried: 0 };
  for (const r of results) {
    if (r.state === 'passed') c.passed += 1;
    else if (r.state === 'passed-retry') { c.passed += 1; c.retried += 1; }
    else if (r.state === 'failed') c.failed += 1;
    else if (r.state === 'skipped') c.skipped += 1;
    else if (r.state === 'running') c.running += 1;
    else c.pending += 1;
  }
  return c;
}

/**
 * node:test prints `ℹ pass N` / `ℹ fail N` when the suite ends. A remote unit
 * run killed by bigfu-run timeout (exit 124) or SSH loss (exit 255) never
 * reaches that summary footer; report it as failed with reason instead of
 * claiming it is still running.
 */
export function unitSummary(text, { finished = false } = {}) {
  if (text === null || text === undefined) return { state: 'absent' };
  const pass = /^ℹ pass (\d+)/m.exec(text);
  const fail = /^ℹ fail (\d+)/m.exec(text);
  if (pass || fail) {
    const failed = fail ? Number(fail[1]) : 0;
    return { state: failed ? 'failed' : 'passed', pass: pass ? Number(pass[1]) : null, fail: failed };
  }
  const timedOut = /^\[bigfu\] timed out after (\d+s)/m.exec(text);
  if (timedOut) return { state: 'failed', pass: null, fail: null, reason: `timed out (${timedOut[1]})` };
  const lost = /^\[bigfu\] (?:lost the connection|error:)/m.exec(text);
  if (lost) return { state: 'failed', pass: null, fail: null, reason: 'BIGFU unreachable' };
  const exited = /^\[bigfu\] exit=(\d+)\b/m.exec(text);
  if (exited && Number(exited[1]) !== 0) return { state: 'failed', pass: null, fail: null, reason: `exit ${exited[1]}` };
  if (finished) {
    if (!text.trim()) return { state: 'absent' };
    return { state: 'failed', pass: null, fail: null, reason: 'did not finish' };
  }
  return { state: 'running' };
}

/**
 * The riders' `--with` tests as the train logged them in its own section:
 *   `  --with checks: unit tests/a.test.js; scenarios ski pip`
 *   `    scenario ski: exit 0`
 *   `    unit: ℹ pass 18 ℹ fail 0 (exit 0)`
 *   `  --with failed: unit ski (logs: …)` / `  --with could not run: …`
 * Null when the section names none.
 */
export function withChecksFromLog(section) {
  let found = null;
  for (const line of section || []) {
    let m;
    if ((m = /^\s+--with checks:(.*)$/.exec(line))) {
      const units = /\bunit((?:\s+[^\s;]+)+)/.exec(m[1])?.[1].trim().split(/\s+/) || [];
      const scenarios = /\bscenarios((?:\s+[^\s;]+)+)/.exec(m[1])?.[1].trim().split(/\s+/) || [];
      found = {
        units: units.map((u) => u.replace(/^tests\//, '').replace(/\.test\.js$/, '')),
        unit: null,
        scenarios: scenarios.map((name) => ({ name, exit: null, state: 'running' })),
        failed: [], couldNotRun: [], state: 'running',
      };
    } else if (!found) {
      continue;
    } else if ((m = /^\s+scenario (\S+): exit (\S+)/.exec(line))) {
      const row = found.scenarios.find((x) => x.name === m[1]);
      // 75, 124 and 130 are the train's own "could not run" exits.
      if (row) { row.exit = m[2]; row.state = m[2] === '0' ? 'passed' : ['75', '124', '130'].includes(m[2]) ? 'error' : 'failed'; }
    } else if ((m = /^\s+unit: (.*)\(exit (\d+)\)/.exec(line))) {
      const pass = /ℹ pass (\d+)/.exec(m[1]);
      const fail = /ℹ fail (\d+)/.exec(m[1]);
      found.unit = { pass: pass ? Number(pass[1]) : null, fail: fail ? Number(fail[1]) : null, exit: Number(m[2]) };
      if (found.state === 'running' && found.scenarios.every((x) => x.state === 'passed') && m[2] === '0') found.state = 'passed';
    } else if ((m = /^\s+--with failed:(.*?)(?: \(logs: .*)?$/.exec(line))) {
      found.failed = m[1].trim().split(/\s+/).filter(Boolean); found.state = 'failed';
    } else if ((m = /^\s+--with could not run:(.*?)(?: \(logs: .*)?$/.exec(line))) {
      found.couldNotRun = m[1].trim().split(/\s+/).filter(Boolean); found.state = 'error';
    }
  }
  // Scenarios only, all green, and no unit line to close the run.
  if (found && found.state === 'running' && !found.units.length && found.scenarios.length && found.scenarios.every((x) => x.state === 'passed')) found.state = 'passed';
  return found;
}

/**
 * Full-gate jobs: one `full-gate/<commit>.json` per staged commit, written by
 * the worker that runs the whole gate after staging (mavericks
 * scripts/train-full-gate.py). The job decides only whether production may
 * take that commit. Indexed by commit, rebuilt when the directory changes;
 * the worker replaces a job file by rename, which moves the directory's mtime.
 */
const FULL_GATE_PENDING = new Set(['queued', 'waiting', 'running']);
const fullGateCache = new Map();
function fullGateIndex(trainDir) {
  const dir = path.join(trainDir, 'full-gate');
  let mtime = 0;
  try { mtime = fs.statSync(dir).mtimeMs; } catch { return new Map(); }
  const cached = fullGateCache.get(dir);
  if (cached && cached.mtime === mtime) return cached.byCommit;
  const byCommit = new Map();
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^[0-9a-f]{40}\.json$/.test(f)); } catch {}
  for (const f of files) {
    const raw = readJson(path.join(dir, f));
    if (raw?.commit === f.slice(0, -5)) byCommit.set(raw.commit, raw);
  }
  if (fullGateCache.size > 64) fullGateCache.clear();
  fullGateCache.set(dir, { mtime, byCommit });
  return byCommit;
}

/** The job's reason without the sentences that only point at a local path. */
export function fullGateDetail(reason) {
  return str(reason).split(/(?<=\.)\s+/)
    .filter((sentence) => sentence && !/^(?:Check|See) \//.test(sentence) && !/^Full gate for staged [0-9a-f]+ failed\.?$/.test(sentence))
    .join(' ')
    .replace(/\b([0-9a-f]{8})[0-9a-f]{32}\b/g, '$1') || null;
}

const gateRider = (r) => ({ branch: str(r?.branch), session: sessionId(r?.session), with: withList(r?.with) });

/** One job as the contract carries it. Liveness and progress are read fresh. */
export function normalizeFullGate(raw, { receiptsDir, roots } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const commit = str(raw.commit);
  const state = str(raw.state) || null;
  const pending = FULL_GATE_PENDING.has(state);
  // The worker records its pid while it waits or runs; a pid that is gone
  // means the job stopped without a result and nothing will finish it.
  const alive = state === 'waiting' || state === 'running' ? pidAlive(raw.pid) === true : null;
  const job = {
    commit,
    candidate: str(raw.branch) || null,
    base: str(raw.base) || null,
    state,
    pending,
    alive,
    reason: str(raw.reason) || null,
    detail: fullGateDetail(raw.reason),
    queuedAt: str(raw.queuedAt) || null,
    updatedAt: str(raw.updatedAt) || null,
    attempt: Number.isInteger(Number(raw.attempt)) && Number(raw.attempt) > 0 ? Number(raw.attempt) : null,
    retry: raw.retry === true,
    riders: Array.isArray(raw.riders) ? raw.riders.map(gateRider).filter((r) => r.branch) : [],
    // Earlier staged commits whose own job was retired because this one
    // covers them, with the riders they carried.
    covers: raw.covered && typeof raw.covered === 'object'
      ? Object.entries(raw.covered).map(([sha, riders]) => ({ commit: sha, riders: Array.isArray(riders) ? riders.map(gateRider).filter((r) => r.branch) : [] }))
      : [],
    evidence: null,
    gate: null,
  };
  if (receiptsDir && commit) {
    if (state === 'failed') job.evidence = evidenceFor(receiptsDir, commit, 'failed');
    else if (state === 'passed') job.evidence = evidenceFor(receiptsDir, commit, 'staged');
    else if (state === 'running' && alive) job.gate = liveGate([], { roots, group: activeGateGroup(receiptsDir, commit) });
  }
  return job;
}

/** Receipts are named by tree; index them by commit, rebuilt when the dir changes. */
const receiptIndexCache = new Map();
function receiptIndex(receiptsDir) {
  let mtime = 0;
  try { mtime = fs.statSync(receiptsDir).mtimeMs; } catch { return new Map(); }
  const cached = receiptIndexCache.get(receiptsDir);
  if (cached && cached.mtime === mtime) return cached.byCommit;
  const byCommit = new Map();
  let files = [];
  try { files = fs.readdirSync(receiptsDir).filter((f) => f.endsWith('.json')); } catch {}
  for (const f of files) {
    const r = readJson(path.join(receiptsDir, f));
    if (r?.commit) byCommit.set(r.commit, r);
  }
  receiptIndexCache.set(receiptsDir, { mtime, byCommit });
  return byCommit;
}

function evidenceFor(receiptsDir, commit, state) {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) return null;
  if (state === 'failed') {
    const dir = path.join(receiptsDir, `failed-${commit.slice(0, 8)}`);
    if (!isDir(dir)) return null;
    const rows = (readText(path.join(dir, 'scenarios.tsv')) || '').split('\n').filter(Boolean).map((r) => parseScenarioRow(r));
    // The producer classifies retries separately. Even an exit-zero retry
    // can be inconclusive when it did not recheck the original assertion.
    const classified = (file) => members(readText(path.join(dir, file)));
    const timedOut = classified('timed-out.txt');
    const unstable = classified('unstable.txt');
    const inconclusive = classified('no-result.txt').filter((n) => !unstable.includes(n) && !timedOut.includes(n));
    const uncertain = new Set([...timedOut, ...unstable, ...inconclusive]);
    return {
      kind: 'failure',
      timedOut, unstable, inconclusive,
      dir,
      unit: unitSummary(readText(path.join(dir, 'unit.log')), { finished: true }),
      failedScenarios: rows.filter((r) => r.state === 'failed' && !uncertain.has(r.name)).map((r) => r.name),
      skippedScenarios: rows.filter((r) => r.state === 'skipped').length,
      scenarioCount: rows.length,
    };
  }
  const receipt = receiptIndex(receiptsDir).get(commit);
  if (!receipt) return null;
  return {
    kind: 'receipt',
    tree: receipt.tree || null,
    gatedAt: receipt.gatedAt || null,
    unit: receipt.unit ? { pass: receipt.unit.pass ?? null, fail: receipt.unit.fail ?? null, seconds: receipt.unit.seconds ?? null } : null,
    playtest: receipt.playtest ? {
      checks: receipt.playtest.checks ?? null,
      seconds: receipt.playtest.seconds ?? null,
      scenarios: receipt.playtest.scenarios ? Object.keys(receipt.playtest.scenarios).length : null,
      retried: Array.isArray(receipt.playtest.retried) ? receipt.playtest.retried : [],
    } : null,
  };
}

function abortedTrainsFromLog(logText, recorded, activeCandidate) {
  if (!logText) return [];
  const lines = logText.split('\n');
  const sections = [];
  let cur = null;
  for (const line of lines) {
    const m = /^== (release\/train-[\w-]+?):?(?:\s|$)/.exec(line);
    if (m) {
      if (cur) sections.push(cur);
      cur = { candidate: m[1], lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) sections.push(cur);
  const out = [];
  for (const s of sections) {
    if (recorded.has(s.candidate) || s.candidate === activeCandidate) continue;
    const boarded = [];
    let commit = null;
    let reason = 'stopped before recording a result';
    for (const l of s.lines) {
      const b = /^\s+boarded (\S+)/.exec(l);
      if (b && !boarded.includes(b[1])) boarded.push(b[1]);
      const g = /^\s*gating ([0-9a-f]{7,40})\b/.exec(l);
      if (g) commit = g[1];
      if (/getcwd: cannot access parent directories/.test(l)) reason = 'starting worktree removed';
      else if (/push to BIGFU failed/i.test(l)) reason = 'push to BIGFU failed';
      else if (/^\[bigfu\] cancelled\b/.test(l) && reason === 'stopped before recording a result') reason = 'cancelled before finishing';
    }
    const startedMs = candidateStartMs(s.candidate);
    out.push({
      candidate: s.candidate,
      commit,
      state: 'stopped',
      at: null,
      startedAt: startedMs ? new Date(startedMs).toISOString() : null,
      durationMs: null,
      members: boarded,
      evidence: { kind: 'aborted', reason },
      _sortMs: startedMs ?? 0,
    });
  }
  return out;
}

function history(trainDir, logText = '', activeCandidate = '') {
  const text = readText(path.join(trainDir, 'history.jsonl')) || '';
  const rows = [];
  const recorded = new Set();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed.state !== 'string' || !parsed.state) continue;
      rows.push(parsed);
      if (parsed?.candidate) recorded.add(str(parsed.candidate));
    } catch {}
  }
  const mapped = rows.map((r) => {
    const startedMs = candidateStartMs(r.candidate);
    const endedMs = ms(r.at);
    const state = str(r.state);
    return {
      candidate: str(r.candidate),
      commit: str(r.commit) || null,
      state,
      at: str(r.at) || null,
      startedAt: startedMs ? new Date(startedMs).toISOString() : null,
      durationMs: startedMs && endedMs && endedMs >= startedMs ? endedMs - startedMs : null,
      members: members(r.members),
      evidence: null,
      _sortMs: endedMs ?? startedMs ?? 0,
    };
  });
  const merged = [...mapped, ...abortedTrainsFromLog(logText, recorded, activeCandidate)]
    .sort((a, b) => b._sortMs - a._sortMs);
  for (const r of merged) delete r._sortMs;
  return merged;
}

/** Median and spread of how long trains that staged took. */
export function typicalDuration(rows) {
  const d = rows.filter((r) => r.state === 'staged' && Number.isFinite(r.durationMs)).map((r) => r.durationMs).sort((a, b) => a - b);
  if (!d.length) return null;
  const q = (p) => d[Math.min(d.length - 1, Math.floor(p * (d.length - 1) + 0.5))];
  return { n: d.length, medianMs: q(0.5), p25Ms: q(0.25), p75Ms: q(0.75), minMs: d[0], maxMs: d[d.length - 1] };
}

/** `Roadmap-Item:` trailers on a branch's commits since what staging serves. */
const trailerCache = new Map();
async function roadmapItems(repoPath, base, head) {
  if (!head || !/^[0-9a-f]{7,40}$/.test(head)) return [];
  const key = `${repoPath}\0${base}\0${head}`;
  if (trailerCache.has(key)) return trailerCache.get(key);
  const range = base && /^[0-9a-f]{7,40}$/.test(base) ? `${base}..${head}` : head;
  let items = [];
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoPath, 'log', '--max-count=200', '--format=%(trailers:key=Roadmap-Item,valueonly,separator=%x0a)', range], { timeout: 4000, maxBuffer: 1 << 20 });
    items = [...new Set(stdout.split('\n').map((s) => s.trim()).filter(Boolean))];
  } catch {}
  if (trailerCache.size > 500) trailerCache.clear();
  trailerCache.set(key, items);
  return items;
}

/** Mtime-cached roadmap item locale index (`roadmap.toml` + `roadmap.archive.toml`). */
const roadmapLocaleCache = new Map();
function statMtime(file) { try { return fs.statSync(file).mtimeMs; } catch { return 0; } }
function roadmapLocaleIndex(repoPath) {
  const activeMtime = statMtime(path.join(repoPath, 'roadmap.toml'));
  if (!activeMtime) return null;
  const archiveMtime = statMtime(path.join(repoPath, 'roadmap.archive.toml'));
  const sig = `${activeMtime}:${archiveMtime}`;
  const cached = roadmapLocaleCache.get(repoPath);
  if (cached && cached.sig === sig) return cached.byKey;
  let loaded = null;
  try { loaded = loadProjectRoadmap(repoPath); } catch { return null; }
  if (!loaded) return null;
  const byKey = new Map();
  const repoName = path.basename(repoPath);
  for (const rec of loaded.records) {
    const info = {
      id: rec.id,
      planId: loaded.planId,
      title: rec.row.summary ? (rec.locale ? (rec.row.description?.match(/\| Title: ([^|]+)/)?.[1]?.trim() || '') : '') : '',
      state: rec.row.roadmap_state || null,
      file: rec.locale.rel_file,
      startLine: rec.locale.start_line,
      endLine: rec.locale.end_line,
      locale: `${rec.locale.rel_file}#L${rec.locale.start_line}-L${rec.locale.end_line}`,
      deeplink: rec.locale.deeplink,
    };
    byKey.set(rec.id, info);
    byKey.set(`${loaded.planId}/${rec.id}`, info);
    byKey.set(`${repoName}/${rec.id}`, info);
  }
  if (roadmapLocaleCache.size > 64) roadmapLocaleCache.clear();
  roadmapLocaleCache.set(repoPath, { sig, byKey });
  return byKey;
}

function resolveRoadmapLocales(repoPath, items) {
  if (!items?.length) return {};
  const idx = roadmapLocaleIndex(repoPath);
  if (!idx) return {};
  const out = {};
  for (const raw of items) {
    const hit = idx.get(raw);
    if (hit) out[raw] = hit;
  }
  return out;
}

/** gate.sh's lock: `<pid> <short sha> <started> <run group>`, while a gate runs. */
function activeGateGroup(receiptsDir, commit) {
  const [pid, sha, , group] = (readText(path.join(receiptsDir, '.active-gate')) || '').trim().split(/\s+/);
  if (!group || !pidAlive(pid) || !group.startsWith(`mav-${sha}-`)) return null;
  if (!sha || !commit || !(commit.startsWith(sha) || sha.startsWith(commit))) return null;
  return group;
}

/** What production serves, from the repo's release log (`.git/release-log.jsonl`). */
export function productionFromLog(text) {
  return deployments(text).production;
}

function deployments(text) {
  let staging = null;
  let prod = null;
  let stagingSince = 0;
  for (const line of str(text).split('\n')) {
    if (!line.trim()) continue;
    let row = null;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.target === 'prod' && row.commit) { prod = { commit: str(row.commit), at: str(row.at) || null }; stagingSince = 0; }
    else if (row?.target === 'staging') {
      if (prod) stagingSince += 1;
      if (/^[0-9a-f]{7,40}$/.test(row.commit)) staging = { commit: str(row.commit), at: str(row.at) || null };
    }
  }
  return { staging, production: prod ? { ...prod, stagingDeploysSince: stagingSince } : null };
}

/**
 * Held branches grouped by why they are held, so nine cards with the same
 * sentence read as one line. The reason text is the train script's own.
 */
export function groupHeld(held) {
  const groups = new Map();
  for (const e of held) {
    const reason = str(e.reason);
    let g = null;
    let m;
    if ((m = /^train (\S+) \(([0-9a-f]+)\) failed its gate(?: in: (.*?))?( with this branch alone)?\. /.exec(reason))) {
      const startedMs = candidateStartMs(m[1]);
      g = { key: `gate:${m[1]}`, kind: m[4] ? 'gate-alone' : 'gate-failed', candidate: m[1], commit: m[2], startedAt: startedMs ? new Date(startedMs).toISOString() : null, failed: str(m[3]).trim().split(/\s+/).filter(Boolean) };
    } else if ((m = /^train (\S+) \(([0-9a-f]+)\): the gate could not finish twice/.exec(reason))) {
      g = { key: `infra:${m[1]}`, kind: 'gate-could-not-run', candidate: m[1], commit: m[2] };
    } else if ((m = /^train (\S+) \(([0-9a-f]+)\) failed build, smoke or its --with checks( with this branch alone)?\. /.exec(reason))) {
      // Since 2026-12-22 a train stages after a build, a smoke check and its
      // riders' --with tests; the full gate runs afterwards and holds nothing.
      const startedMs = candidateStartMs(m[1]);
      g = { key: `stage:${m[1]}`, kind: 'staging-checks-failed', candidate: m[1], commit: m[2], startedAt: startedMs ? new Date(startedMs).toISOString() : null, alone: Boolean(m[3]) };
    } else if ((m = /^train (\S+) \(([0-9a-f]+)\): staging checks could not finish twice/.exec(reason))) {
      g = { key: `stage-infra:${m[1]}`, kind: 'staging-checks-could-not-run', candidate: m[1], commit: m[2] };
    } else if ((m = /^conflicts with the train in: (.+?)\. Merge /.exec(reason))) {
      g = { key: 'conflict', kind: 'conflict' };
      e.conflictFiles = m[1].trim().split(/\s+/).filter(Boolean);
    } else if (/^its unit tests failed before boarding/.test(reason)) {
      g = { key: 'check', kind: 'check-failed' };
    } else {
      g = { key: `other:${reason}`, kind: 'other', reason: reason || null };
    }
    const have = groups.get(g.key) || { ...g, entries: [], oldestHeldAt: null, newestHeldAt: null };
    have.entries.push(e);
    const t = ms(e.heldAt);
    if (t !== null) {
      if (have.oldestHeldAt === null || t < ms(have.oldestHeldAt)) have.oldestHeldAt = e.heldAt;
      if (have.newestHeldAt === null || t > ms(have.newestHeldAt)) have.newestHeldAt = e.heldAt;
    }
    groups.set(g.key, have);
  }
  // Newest trouble first.
  return [...groups.values()].map(({ key, ...g }) => g).sort((a, b) => (ms(b.newestHeldAt) ?? 0) - (ms(a.newestHeldAt) ?? 0));
}

/**
 * Is the train doing its job? One level and the facts behind it; the view
 * writes the sentence. Red means nothing is getting through: queued work with
 * no train running, two or more trains in a row that did not stage, or staging
 * unchanged for STALE_STAGING_MS while work waits. Amber means it is moving
 * but something needs a person: the last train did not stage, the full gate
 * failed or stopped on the commit staging serves (production may not take
 * it), branches are held, or a branch is queued twice.
 */
export function computeHealth({ now, staging, production, train, conductor, queue, riding, held, history: past }) {
  const active = Boolean(train?.active && conductor?.alive);
  let misses = 0;
  for (const r of past) { if (r.state === 'staged') break; misses += 1; }
  const stagedMs = ms(staging?.stagedAt);
  const sinceStagedMs = stagedMs === null ? null : Math.max(0, now - stagedMs);
  const waiting = queue.length + riding.length + held.length;
  const duplicates = queue.filter((e) => e.alsoRiding).length;
  const stuck = !conductor?.alive && (queue.length + riding.length > 0 || train?.interrupted || train?.active);
  const stale = waiting > 0 && sinceStagedMs !== null && sinceStagedMs > STALE_STAGING_MS;
  // The full gate on what staging serves. Failed, or waiting/running under a
  // worker that is gone, means production cannot take the commit until
  // someone acts. Not a fault once production already serves that commit.
  const fullGate = staging?.fullGate || null;
  const gateBlocks = Boolean(fullGate) && production?.commit !== fullGate.commit
    && (fullGate.state === 'failed' || ((fullGate.state === 'waiting' || fullGate.state === 'running') && fullGate.alive === false));
  let level = 'green';
  let code = waiting || active ? 'moving' : 'idle';
  if (stuck) { level = 'red'; code = 'stuck'; }
  else if (stale) { level = 'red'; code = 'stale'; }
  else if (misses >= 2) { level = 'red'; code = 'failing'; }
  else if (staging?.disputed) { level = 'amber'; code = 'staging-disputed'; }
  else if (misses === 1) { level = 'amber'; code = 'last-missed'; }
  else if (gateBlocks && fullGate.state === 'failed') { level = 'amber'; code = 'full-gate-failed'; }
  else if (gateBlocks) { level = 'amber'; code = 'full-gate-stopped'; }
  else if (staging?.gateMissing && production?.commit !== staging.commit) { level = 'amber'; code = 'full-gate-missing'; }
  else if (staging?.workerStopped) { level = 'amber'; code = 'worker-stopped'; }
  else if (held.length) { level = 'amber'; code = 'held'; }
  else if (duplicates) { level = 'amber'; code = 'duplicates'; }
  else if (!past.length) { level = 'amber'; code = 'no-history'; }
  return {
    level, code, sinceStagedMs, misses,
    recentStates: past.slice(0, 5).map((r) => r.state),
    lastFailed: past[0]?.state === 'failed' ? (past[0].evidence?.failedScenarios || []) : [],
    queued: queue.length, riding: riding.length, held: held.length, duplicates, active,
    fullGate: fullGate?.state || null,
    fullGateFailed: fullGate?.state === 'failed' ? (fullGate.evidence?.failedScenarios || []) : [],
    staleAfterMs: STALE_STAGING_MS,
  };
}

/** The whole state of one repository's train, as the contract defines it. */
export async function readTrainState(repoPath, { now = Date.now(), tempRoots: roots } = {}) {
  const repo = path.basename(repoPath);
  const trainDir = path.join(repoPath, '.git', 'release-train');
  const receiptsDir = path.join(repoPath, '.git', 'gate-receipts');
  if (!isDir(trainDir)) return null;

  const current = readJson(path.join(trainDir, 'current.json'));
  const logText = readText(path.join(trainDir, 'train.log'));
  const conductorLine = (readText(path.join(trainDir, 'conductor')) || '').trim().split(/\s+/);
  const conductor = conductorLine[0] ? { pid: Number(conductorLine[0]) || null, since: conductorLine[1] || null, alive: pidAlive(conductorLine[0]) } : null;

  const currentEndedMs = current && typeof current === 'object' ? ms(current.endedAt) : null;
  const currentState = current && typeof current === 'object' ? str(current.state) : '';
  const unfinished = Boolean(current?.branch) && currentEndedMs === null &&
    !['staged', 'failed', 'idle', 'stopped', 'blocked', 'empty'].includes(currentState);
  // A killed conductor can leave current.json untouched. Its cleanup can
  // also remove the PID file while returning the riders to the queue.
  const interrupted = unfinished && !conductor?.alive;
  const currentActive = unfinished && !interrupted;

  const queue = entries(trainDir, 'queue');
  const riding = entries(trainDir, 'riding');
  const held = entries(trainDir, 'held');
  const done = entries(trainDir, 'done').slice(0, 20);
  const all = history(trainDir, logText, currentActive ? str(current.branch) : '');
  const past = all.slice(0, HISTORY_LIMIT);
  const typical = typicalDuration(past);

  // The deploy log is written before enqueue/finish and also records deploys
  // outside a train. A no-op train can finish without deploying anything.
  const { staging: deployed, production } = deployments(readText(path.join(repoPath, '.git', 'release-log.jsonl')));
  const lastStaged = all.find((r) => r.state === 'staged');
  const logged = stagingFromLog(logText);
  const commit = deployed?.commit || lastStaged?.commit || null;
  const matched = commit && all.find((r) => r.state === 'staged' && r.commit === commit);
  const staging = {
    ...logged, commit, candidate: matched?.candidate || null,
    stagedAt: deployed?.at || matched?.at || null,
    source: deployed ? 'release-log' : matched ? 'history' : null,
    disputed: Boolean((logged.loggedCommit && !commit?.startsWith(logged.loggedCommit))
      || (lastStaged && deployed && deployed.commit !== lastStaged.commit)),
  };

  // The full gate, per staged commit. A train with no `full-gate/` directory
  // has none: every field below is then null or empty.
  const jobs = fullGateIndex(trainDir);
  const gateOptions = { receiptsDir, roots };
  staging.fullGate = normalizeFullGate(jobs.get(staging.commit), gateOptions);
  staging.gateMissing = Boolean(commit && !staging.fullGate?.state &&
    (jobs.size || (current?.commit === commit && /(?:gate submitted|gate submission failed)/.test(current.reason))));
  for (const r of past) {
    // Only the bounded detail rows need to open evidence. A successful
    // staging run and a failed subsequent full gate are independent results.
    r.evidence ??= evidenceFor(receiptsDir, r.commit, r.state);
    const job = r.state === 'staged' ? jobs.get(r.commit) : null;
    r.fullGate = job ? {
      state: str(job.state) || null, updatedAt: str(job.updatedAt) || null, attempt: Number(job.attempt) || null,
      detail: fullGateDetail(job.reason),
      evidence: job.state === 'failed' ? evidenceFor(receiptsDir, r.commit, 'failed') : null,
    } : null;
  }
  const fullGates = [...jobs.values()].filter((j) => FULL_GATE_PENDING.has(str(j.state)))
    .sort((a, b) => (ms(a.queuedAt) ?? 0) - (ms(b.queuedAt) ?? 0))
    .map((j) => (str(j.commit) === staging.commit ? staging.fullGate : normalizeFullGate(j, gateOptions)));

  staging.workerStopped = Boolean(staging.fullGate?.state === 'queued' && fullGates.some((j) => j.alive === false)
    && !fullGates.some((j) => j.alive === true));

  let train = null;
  if (current && typeof current === 'object' && current.branch) {
    const startedMs = ms(current.startedAt) ?? candidateStartMs(current.branch);
    const endedMs = currentEndedMs;
    const state = currentState;
    const active = currentActive;
    const section = logSection(logText, current.branch);
    train = {
      candidate: str(current.branch),
      state,
      active, interrupted,
      commit: str(current.commit) || null,
      startedAt: startedMs ? new Date(startedMs).toISOString() : null,
      endedAt: str(current.endedAt) || null,
      reason: str(current.reason) || null,
      members: members(current.members),
      elapsedMs: startedMs && !interrupted ? (endedMs || now) - startedMs : null,
      // The gate lock is this train's only when it names this train's commit.
      // A train that is merging has no commit yet, and the lock then belongs
      // to a full gate running for an earlier staged commit.
      gate: active ? liveGate(section, { roots, group: str(current.commit) ? activeGateGroup(receiptsDir, str(current.commit)) : null }) : null,
      withChecks: withChecksFromLog(section),
      log: section.slice(-LOG_TAIL_LINES),
    };
  }

  // A branch queued again while it rides the train that is out.
  for (const e of queue) e.alsoRiding = riding.some((r) => r.branch === e.branch && e.head && r.head === e.head);
  const ended = all.filter((r) => { const t = ms(r.at); return t !== null && t <= now && now - t <= RECENT_WINDOW_MS; });
  const waitingEntries = [...queue, ...riding, ...held].filter((e) => ms(e.at) !== null).sort((a, b) => ms(a.at) - ms(b.at));

  const base = staging.commit;
  await Promise.all([...queue, ...riding, ...held].map(async (e) => {
    e.roadmapItems = await roadmapItems(repoPath, base, e.head);
    e.roadmapLocales = resolveRoadmapLocales(repoPath, e.roadmapItems);
  }));

  return {
    contract: TRAIN_CONTRACT,
    repo,
    repoPath,
    generatedAt: new Date(now).toISOString(),
    health: computeHealth({ now, staging, production, train, conductor, queue, riding, held, history: all }),
    staging,
    production,
    conductor,
    train,
    riding,
    queue,
    held,
    heldGroups: groupHeld(held),
    oldestWaiting: waitingEntries[0] ? { branch: waitingEntries[0].branch, at: waitingEntries[0].at, bucket: waitingEntries[0].bucket } : null,
    recent: { windowMs: RECENT_WINDOW_MS, ended: ended.length, staged: ended.filter((r) => r.state === 'staged').length },
    recentlyLanded: done,
    fullGates,
    history: past,
    typical,
    stats: {
      trains: past.length,
      staged: past.filter((r) => r.state === 'staged').length,
      failed: past.filter((r) => r.state === 'failed').length,
      stopped: past.filter((r) => r.state === 'stopped').length,
      blocked: past.filter((r) => r.state === 'blocked').length,
    },
  };
}
