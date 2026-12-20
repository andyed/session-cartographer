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

const execFileAsync = promisify(execFile);

export const TRAIN_CONTRACT = 'carto.release-train/1';
const HISTORY_LIMIT = 40;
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
  const key = (e) => ms(e.heldAt || e.stagedAt || e.at) ?? 0;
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
    session: /^[\w-]{1,256}$/.test(str(raw.session)) ? str(raw.session) : null,
    at: str(raw.at) || null,
    // Pre-boarding check (chore/train-fail-fast). Absent on older trains.
    check,
    checkReason: str(raw.checkReason) || null,
    checkLog: str(raw.checkLog) || null,
    checkedAt: str(raw.checkedAt) || null,
    // A `running` check whose process has gone is what the train itself calls
    // an error at boarding time; say so before it gets there.
    checkAlive: check === 'running' ? pidAlive(raw.checkPid) : null,
    reason: str(raw.reason) || null,
    heldAt: str(raw.heldAt) || null,
    candidate: str(raw.candidate) || null,
    candidateCommit: str(raw.candidateCommit) || null,
    stagedAt: str(raw.stagedAt) || null,
    roadmapItems: [],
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
  return start >= 0 ? lines.slice(start) : [];
}

/** What staging serves, from the last `staged <sha> -> <url>` line. */
function stagingFromLog(logText) {
  if (!logText) return { url: null };
  const re = /^staged ([0-9a-f]{7,40}) -> (https?:\/\/\S+)/gm;
  let m; let last = null;
  while ((m = re.exec(logText))) last = m;
  return last ? { url: last[2], loggedCommit: last[1] } : { url: null };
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
export function liveGate(section, { roots } = {}) {
  let suffix = null;
  for (const line of section) {
    const m = /group mav-[0-9a-f]+-\d+-([A-Za-z0-9]+)\b/.exec(line);
    if (m) suffix = m[1];
  }
  if (!suffix) return null;
  const searchRoots = roots || (cachedTempRoots ||= tempRoots());
  const dir = searchRoots.map((r) => path.join(r, `mav-gate.${suffix}`)).find(isDir);
  if (!dir) return { found: false };
  const plan = (readText(path.join(dir, 'plan')) || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const scenarios = plan.slice(3);
  const results = [];
  for (const name of scenarios) {
    const row = readText(path.join(dir, `sc-${name}.tsv`));
    results.push(row === null ? { name, state: 'pending' } : parseScenarioRow(row.trim(), name));
  }
  let claimed = [];
  try { claimed = fs.readdirSync(dir).filter((f) => f.startsWith('claimed-')).map((f) => f.replace(/^claimed-\d+-\d+-/, '')); } catch {}
  for (const r of results) if (r.state === 'pending' && claimed.includes(r.name)) r.state = 'running';
  return {
    found: true,
    playHost: plan[0] || null,
    lanes: Number(plan[1]) || null,
    unitHost: plan[2] || null,
    unit: unitSummary(readText(path.join(dir, 'unit.log'))),
    cancelled: fs.existsSync(path.join(dir, 'cancelled')),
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

/** node:test prints `ℹ pass N` / `ℹ fail N` when the suite ends. */
export function unitSummary(text) {
  if (text === null || text === undefined) return { state: 'absent' };
  const pass = /^ℹ pass (\d+)/m.exec(text);
  const fail = /^ℹ fail (\d+)/m.exec(text);
  if (!pass && !fail) return { state: 'running' };
  const failed = fail ? Number(fail[1]) : 0;
  return { state: failed ? 'failed' : 'passed', pass: pass ? Number(pass[1]) : null, fail: failed };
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
  if (!commit) return null;
  if (state === 'failed') {
    const dir = path.join(receiptsDir, `failed-${commit.slice(0, 8)}`);
    if (!isDir(dir)) return null;
    const rows = (readText(path.join(dir, 'scenarios.tsv')) || '').split('\n').filter(Boolean).map((r) => parseScenarioRow(r));
    return {
      kind: 'failure',
      dir,
      unit: unitSummary(readText(path.join(dir, 'unit.log'))),
      failedScenarios: rows.filter((r) => r.state === 'failed').map((r) => r.name),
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

function history(trainDir, receiptsDir) {
  const text = readText(path.join(trainDir, 'history.jsonl')) || '';
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  return rows.slice(-HISTORY_LIMIT).reverse().map((r) => {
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
      evidence: evidenceFor(receiptsDir, str(r.commit), state),
    };
  });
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

  const queue = entries(trainDir, 'queue');
  const riding = entries(trainDir, 'riding');
  const held = entries(trainDir, 'held');
  const done = entries(trainDir, 'done').slice(0, 20);
  const past = history(trainDir, receiptsDir);
  const typical = typicalDuration(past);

  // What staging serves: the last staged train. train.log names the URL.
  const lastStaged = past.find((r) => r.state === 'staged') || null;
  const staging = { ...stagingFromLog(logText), commit: lastStaged?.commit || null, candidate: lastStaged?.candidate || null, stagedAt: lastStaged?.at || null };

  let train = null;
  if (current && typeof current === 'object' && current.branch) {
    const startedMs = ms(current.startedAt) ?? candidateStartMs(current.branch);
    const endedMs = ms(current.endedAt);
    const state = str(current.state);
    const active = !endedMs && !['staged', 'failed', 'idle'].includes(state);
    const section = logSection(logText, current.branch);
    train = {
      candidate: str(current.branch),
      state,
      active,
      commit: str(current.commit) || null,
      startedAt: startedMs ? new Date(startedMs).toISOString() : null,
      endedAt: str(current.endedAt) || null,
      reason: str(current.reason) || null,
      members: members(current.members),
      elapsedMs: startedMs ? (endedMs || now) - startedMs : null,
      gate: active ? liveGate(section, { roots }) : null,
      log: section.slice(-LOG_TAIL_LINES),
    };
  }

  const base = staging.commit;
  await Promise.all([...queue, ...riding, ...held].map(async (e) => { e.roadmapItems = await roadmapItems(repoPath, base, e.head); }));

  return {
    contract: TRAIN_CONTRACT,
    repo,
    repoPath,
    generatedAt: new Date(now).toISOString(),
    staging,
    conductor,
    train,
    riding,
    queue,
    held,
    recentlyLanded: done,
    history: past,
    typical,
    stats: {
      trains: past.length,
      staged: past.filter((r) => r.state === 'staged').length,
      failed: past.filter((r) => r.state === 'failed').length,
    },
  };
}
