// `carto.plans/1` model: discovers roadmaip `roadmap.toml` (+ `roadmap.archive.toml`)
// and legacy `roadmap.json` plans across `$CARTOGRAPHER_DEV_DIR`, enriches item states
// with Git `Roadmap-Item:` commit trailers, validates SPEC Rules 1-16, computes release
// lanes, feature-area WIP/staleness, dependency graphs, and joins live release-train
// state where `.git/release-train/` exists.
//
// Read-only by design: never writes to any plan file or git repository.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseRoadmapFile } from '../../scripts/roadmap-source.js';
import { isNonProject } from '../../scripts/non-projects.js';
import { readTrainState } from './release-trains.js';

const execFileAsync = promisify(execFile);

export const PLANS_CONTRACT = 'carto.plans/1';
const MAX_PLAN_BYTES = 5 * 1024 * 1024;
const MAX_DOC_BYTES = 512 * 1024;
const DOC_EXTS = new Set(['.md', '.txt', '.toml', '.json']);
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;
const TARGET_PATTERN = /^\d{4}-(?:Q[1-4]|0[1-9]|1[0-2])$/;
const RECEIPT_RESULTS = ['met', 'partial', 'failed'];
const HORIZON_ORDER = ['now', 'next', 'later'];
const STALE_AREA_DAYS = 7;

const RESOLUTIONS = {
  done: [],
  dropped: ['reason'],
  superseded: ['superseded_by', 'reason'],
  duplicate: ['duplicate_of'],
  moot: ['reason'],
  conceded: ['reason'],
  reverted: ['reason'],
};

const TRAILER_LINE = /^Roadmap-Item:[ \t]*(.+?)[ \t]*$/gim;
const TRAILER_REF = /^(?:([\w.-]+)\/)?([\w.-]+)(?:#([\w.-]+))?(\s.*)?$/;

export function parseRoadmapTrailers(message) {
  const rows = [];
  for (const [, value] of String(message || '').matchAll(TRAILER_LINE)) {
    value.split(',').forEach((part, at) => {
      const m = TRAILER_REF.exec(part.trim());
      if (!m || (at > 0 && m[4])) return;
      const [, rawPlan, item, rawCriterion] = m;
      const plan = rawPlan || null;
      const criterion = rawCriterion || null;
      if (!rows.some((r) => r.plan === plan && r.item === item && r.criterion === criterion)) {
        rows.push({ plan, item, criterion });
      }
    });
  }
  return rows;
}

function isLinkedWorktree(dir) {
  try { return fs.lstatSync(path.join(dir, '.git')).isFile(); } catch { return false; }
}

/**
 * Discover repositories under `corpusRoot` (depth <= 2) holding `roadmap.toml`
 * or standalone legacy `roadmap.json`. Returns stable `repoKey` relative names
 * (`psychodeli-webgl-port`, `scrutinizer-repo/scrutinizer2025`, etc.).
 */
export function discoverPlanRepos(corpusRoot) {
  const root = path.resolve(corpusRoot);
  const found = [];
  const skip = new Set(['node_modules', '.git', 'worktrees', '.obsidian', 'dist', 'build', 'output']);

  const visit = (dir, relKey, depth) => {
    if (depth > 2) return;
    const baseName = path.basename(dir);
    if (depth > 0 && (baseName.startsWith('.') || skip.has(baseName) || isNonProject(baseName))) return;
    if (relKey.startsWith('roadmaip/examples')) return;
    if (isLinkedWorktree(dir)) return;

    const tomlPath = path.join(dir, 'roadmap.toml');
    const jsonPath = path.join(dir, 'roadmap.json');
    const archivePath = path.join(dir, 'roadmap.archive.toml');
    let hasToml = false;
    let hasJson = false;
    try { hasToml = fs.statSync(tomlPath).isFile(); } catch {}
    try { hasJson = fs.statSync(jsonPath).isFile(); } catch {}

    if (hasToml || hasJson) {
      let hasArchive = false;
      try { hasArchive = hasToml && fs.statSync(archivePath).isFile(); } catch {}
      let hasTrain = false;
      try { hasTrain = fs.statSync(path.join(dir, '.git', 'release-train')).isDirectory(); } catch {}
      found.push({
        repo: relKey || baseName,
        dirPath: dir,
        planPath: hasToml ? tomlPath : jsonPath,
        archivePath: hasArchive ? archivePath : null,
        hasJsonSibling: hasToml && hasJson,
        format: hasToml ? 'toml' : 'json',
        hasTrain,
      });
    }

    if (depth >= 2) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const childRel = relKey ? `${relKey}/${ent.name}` : ent.name;
      visit(path.join(dir, ent.name), childRel, depth + 1);
    }
  };

  visit(root, '', 0);
  return found.sort((a, b) => a.repo.localeCompare(b.repo));
}

function formatLocale(loc) {
  if (!loc) return null;
  const spans = Array.isArray(loc.spans) && loc.spans.length
    ? loc.spans
    : [{ start_line: loc.start_line, end_line: loc.end_line }];
  return `${loc.rel_file}#${spans.map((s) => `L${s.start_line}-L${s.end_line}`).join(',')}`;
}

const rankOfHorizon = (h) => {
  const i = HORIZON_ORDER.indexOf(h);
  return i < 0 ? HORIZON_ORDER.length : i;
};

export function itemHorizon(placements = []) {
  if (!placements?.length) return 'inbox';
  const live = placements.map((p) => p.horizon).filter((h) => h && h !== 'past');
  if (!live.length) return 'past';
  return [...live].sort((a, b) => rankOfHorizon(a) - rankOfHorizon(b))[0];
}

export function stateLabel(item, { workCommits = 0 } = {}) {
  if (item.closed && typeof item.closed === 'object') return `Closed: ${item.closed.resolution || 'done'}`;
  if (item.parked) return 'Parked';
  if (item.waiting_on) return 'Waiting';
  if ((Array.isArray(item.receipt) && item.receipt.length > 0) || workCommits > 0) return 'In progress';
  const horizon = itemHorizon(item.placements);
  if (horizon === 'now' || horizon === 'next') return 'Open';
  return horizon === 'past' ? 'Slipped' : 'Backlogged';
}

export function stageOf(item) {
  if (item.closed && typeof item.closed === 'object') return item.closed.resolution === 'done' ? 'shipped' : 'closed';
  if (item.kind === 'epic') return item.parts?.length ? 'broken down' : 'needs breakdown';
  if (item.placements?.length) return 'placed';
  if (item.done_when?.length) return 'shaped';
  return 'idea';
}

export function criterionResults(item) {
  const receipts = [
    ...(Array.isArray(item.receipt) ? item.receipt : []),
    ...(Array.isArray(item.trailerReceipts) ? item.trailerReceipts : []),
  ];
  return (Array.isArray(item.done_when) ? item.done_when : [])
    .filter((c) => c && typeof c === 'object' && c.id)
    .map((c) => {
      const mine = receipts.filter((r) => r?.criterion === c.id);
      let latest = null;
      for (const r of mine) {
        if (!RECEIPT_RESULTS.includes(r.result)) continue;
        if (!latest || !r.at || !latest.at || String(r.at) >= String(latest.at)) latest = r;
      }
      return {
        id: c.id,
        text: c.text || '',
        kind: c.kind || 'delivery',
        check: c.check || null,
        receipts: mine.length,
        result: latest ? latest.result : mine.length ? 'unstated' : 'none',
      };
    });
}

/**
 * `waiting_on` as one shape. A plan may write it as a bare name
 * (`waiting_on = "Sol"`), and the owner either as `owner` or by their own name,
 * which the repository's Git user.name supplies. No name at all means the owner.
 */
export function waitingOf(raw, ownerName = '') {
  if (!raw) return null;
  const entry = typeof raw === 'object' && !Array.isArray(raw) ? raw : { who: String(raw) };
  const who = String(entry.who || 'owner').trim();
  const full = String(ownerName || '').trim().toLowerCase();
  const names = new Set(['owner', full, full.split(/\s+/)[0]].filter(Boolean));
  return { ...entry, who, onOwner: names.has(who.toLowerCase()) };
}

export function aheadOf(item) {
  if (item.closed) return null;
  const all = criterionResults(item);
  const delivery = all.filter((c) => c.kind !== 'outcome');
  if (!delivery.length || !delivery.every((c) => c.result === 'met' || c.result === 'unstated')) return null;
  const outcome = all.filter((c) => c.kind === 'outcome' && !['met', 'unstated'].includes(c.result));
  const unstated = all.filter((c) => c.result === 'unstated').map((c) => c.id);
  return { ready: !unstated.length && !outcome.length, unstated, outcome: outcome.map((c) => c.id) };
}

// LRU cache for Git trailer commits keyed by `${dirPath}:${headSha}`
const trailerCache = new Map();

async function gitExec(cwd, args, timeout = 12_000) {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout.trimEnd();
  } catch {
    return null;
  }
}

export async function readRepoTrailerCommits(dirPath, planId) {
  const head = await gitExec(dirPath, ['rev-parse', '--verify', '--quiet', 'HEAD'], 4000);
  const ownerName = await gitExec(dirPath, ['config', '--get', 'user.name'], 3000);
  if (!head) return { head: null, branch: null, headDate: null, ownerName, byItem: new Map() };
  const branch = await gitExec(dirPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 3000);
  const headDate = await gitExec(dirPath, ['log', '-1', '--format=%cs', head], 3000);
  const cacheKey = `${dirPath}:${head}:${planId}`;
  if (trailerCache.has(cacheKey)) {
    return { head, branch, headDate, ownerName, byItem: trailerCache.get(cacheKey) };
  }
  const log = await gitExec(dirPath, ['log', head, '-E', '--grep=^Roadmap-Item:', '--format=%H%x1f%cs%x1f%s%x1f%B%x1e']);
  const byItem = new Map();
  if (log) {
    for (const rec of log.split('\x1e')) {
      const [hash, date, subject, body] = rec.trim().split('\x1f');
      if (!hash) continue;
      for (const { plan, item, criterion } of parseRoadmapTrailers(body)) {
        if (plan && plan !== planId) continue;
        if (!byItem.has(item)) byItem.set(item, []);
        const rows = byItem.get(item);
        if (!rows.some((r) => r.hash === hash && r.criterion === criterion)) {
          rows.push({
            hash,
            shortHash: hash.slice(0, 8),
            date,
            subject,
            criterion: criterion || null,
            planEdit: /^docs\(roadmap\)/.test(subject || ''),
          });
        }
      }
    }
  }
  if (trailerCache.size >= 64) trailerCache.delete(trailerCache.keys().next().value);
  trailerCache.set(cacheKey, byItem);
  return { head, branch, headDate, ownerName, byItem };
}

function readBoundedFileSync(filePath, maxBytes) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('Not a regular file');
    if (st.size > maxBytes) throw new Error(`File exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    if (buf.subarray(0, offset).includes(0)) throw new Error('File is not plain text');
    return { text: buf.subarray(0, offset).toString('utf8'), mtimeMs: st.mtimeMs, size: st.size };
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeLegacyJson(raw, entry) {
  if (!raw || typeof raw !== 'object' || typeof raw.product !== 'string' || !raw.product.trim()) {
    throw new Error('Legacy roadmap.json requires a nonempty "product" string');
  }
  const lines = (Array.isArray(raw.lines) ? raw.lines : []).map((l) => ({
    id: String(l.line || 'line'),
    title: String(l.line || 'Line'),
    platforms: Array.isArray(l.platforms) ? l.platforms : [],
    rolling: Boolean(l.rolling),
  }));
  const phases = [];
  const itemMap = new Map();
  for (const [id, feat] of Object.entries(raw.features || {})) {
    itemMap.set(id, {
      ...feat,
      id,
      title: String(feat?.title || id),
      placements: [],
      parts: [],
      stateLabel: feat?.state ? `Recorded: ${feat.state}` : 'Unspecified',
      stage: feat?.state === 'shipped' ? 'shipped' : 'idea',
      horizon: 'inbox',
      criteria: [],
      ahead: null,
      locale: null,
      commits: [],
      workCommitCount: 0,
    });
  }
  for (const rawLine of Array.isArray(raw.lines) ? raw.lines : []) {
    const lineId = String(rawLine.line || 'line');
    if (rawLine.rolling) {
      for (const sh of Array.isArray(rawLine.ships) ? rawLine.ships : []) {
        const it = itemMap.get(sh.feature);
        if (it) it.placements.push({ line: lineId, phase: null, platforms: sh.platforms || rawLine.platforms || [], horizon: 'rolling', withLabel: sh.with || null });
      }
    } else {
      for (const ver of Array.isArray(rawLine.versions) ? rawLine.versions : []) {
        const pid = `${lineId}:${ver.version}`;
        const horizon = ver.slot || 'unspecified';
        phases.push({ id: pid, title: String(ver.version), line: lineId, horizon, goal: ver.goal || null });
        for (const sh of Array.isArray(ver.ships) ? ver.ships : []) {
          const it = itemMap.get(sh.feature);
          if (it) it.placements.push({ line: lineId, phase: pid, platforms: sh.platforms || rawLine.platforms || [], horizon });
        }
      }
    }
  }
  for (const u of Array.isArray(raw.unplaced) ? raw.unplaced : []) {
    const it = itemMap.get(u.feature);
    if (it) it.unplacedReason = u.why || null;
  }
  const items = [...itemMap.values()].map((it) => ({ ...it, horizon: itemHorizon(it.placements) }));
  return {
    repo: entry.repo,
    source: entry.planPath,
    status: 'ok',
    format: 'legacy-json',
    id: raw.product,
    title: raw.product,
    lines,
    phases,
    areas: [],
    personas: [],
    useCases: [],
    references: [],
    items,
    validation: {
      errors: [],
      warnings: [{ rule: 1, code: 'legacy-json', subject: raw.product, message: 'Legacy roadmap.json format; convert to roadmap.toml (docs/SPEC.md)' }],
    },
  };
}

export async function loadSingleRepoPlan(entry, { includeTrains = true } = {}) {
  let mainFile;
  try {
    mainFile = readBoundedFileSync(entry.planPath, MAX_PLAN_BYTES);
  } catch (error) {
    return {
      repo: entry.repo,
      source: entry.planPath,
      status: 'invalid',
      format: entry.format,
      id: null,
      title: entry.repo,
      error: error.message,
      validation: { errors: [{ rule: 2, code: 'read-error', subject: entry.repo, message: error.message }], warnings: [] },
      items: [],
      lines: [],
      phases: [],
      areas: [],
    };
  }

  if (entry.format === 'json') {
    try {
      const parsed = JSON.parse(mainFile.text);
      return normalizeLegacyJson(parsed, entry);
    } catch (error) {
      return {
        repo: entry.repo,
        source: entry.planPath,
        status: 'invalid',
        format: 'json',
        id: null,
        title: entry.repo,
        error: error.message,
        validation: { errors: [{ rule: 2, code: 'parse-error', subject: entry.repo, message: error.message }], warnings: [] },
        items: [],
        lines: [],
        phases: [],
        areas: [],
      };
    }
  }

  // TOML plan (+ optional sibling roadmap.archive.toml)
  let mainParsed;
  let archiveParsed = null;
  try {
    mainParsed = parseRoadmapFile(mainFile.text, entry.planPath);
    if (entry.archivePath) {
      const archFile = readBoundedFileSync(entry.archivePath, MAX_PLAN_BYTES);
      archiveParsed = parseRoadmapFile(archFile.text, entry.archivePath);
    }
  } catch (error) {
    return {
      repo: entry.repo,
      source: entry.planPath,
      status: 'invalid',
      format: 'toml',
      id: null,
      title: entry.repo,
      error: error.message,
      validation: { errors: [{ rule: 2, code: 'parse-error', subject: entry.repo, message: error.message }], warnings: [] },
      items: [],
      lines: [],
      phases: [],
      areas: [],
    };
  }

  const errors = [];
  const warnings = [];
  const addErr = (rule, code, subject, message, locale = null) =>
    errors.push({ rule, code, subject, message, ...(locale ? { locale } : {}) });
  const addWarn = (rule, code, subject, message, locale = null) =>
    warnings.push({ rule, code, subject, message, ...(locale ? { locale } : {}) });

  if (entry.hasJsonSibling) {
    addWarn(1, 'retired-json-sibling', 'roadmap.json', 'Retired roadmap.json still sits beside roadmap.toml');
  }

  const meta = mainParsed.roadmap || {};
  const hasMeta = Object.keys(meta).length > 0;
  if (mainParsed.schema === undefined && !hasMeta) {
    const errMsg = 'Not a roadmaip plan yet: add `schema = 1` and `[roadmap]` with `id` and `title`';
    addErr(1, 'not-roadmaip', entry.repo, errMsg);
    return {
      repo: entry.repo,
      source: entry.planPath,
      status: 'invalid',
      format: 'toml',
      id: null,
      title: entry.repo,
      error: errMsg,
      validation: { errors, warnings },
      items: [],
      lines: [],
      phases: [],
      areas: [],
    };
  }
  if (mainParsed.schema !== 1) {
    const errMsg = `Unsupported schema: ${mainParsed.schema} (expected 1)`;
    addErr(1, 'unsupported-schema', entry.repo, errMsg);
    return {
      repo: entry.repo,
      source: entry.planPath,
      status: 'invalid',
      format: 'toml',
      id: meta.id || null,
      title: meta.title || entry.repo,
      error: errMsg,
      validation: { errors, warnings },
      items: [],
      lines: [],
      phases: [],
      areas: [],
    };
  }
  if (!hasMeta || typeof meta.id !== 'string' || !meta.id.trim() || typeof meta.title !== 'string' || !meta.title.trim()) {
    const errMsg = 'Missing `[roadmap]` table with `id` and `title`';
    addErr(1, 'missing-roadmap', entry.repo, errMsg);
    return {
      repo: entry.repo,
      source: entry.planPath,
      status: 'invalid',
      format: 'toml',
      id: meta.id || null,
      title: meta.title || entry.repo,
      error: errMsg,
      validation: { errors, warnings },
      items: [],
      lines: [],
      phases: [],
      areas: [],
    };
  }

  for (const extraKey of mainParsed.extraTopKeys || []) {
    addWarn(14, 'unknown-key', extraKey, `Unknown top-level table or key "${extraKey}"`);
  }

  // Merge archive items & phases, rejecting duplicate item IDs
  const locales = new Map(mainParsed.locales);
  const rawItemsMap = new Map(mainParsed.items);
  if (archiveParsed) {
    for (const [id, loc] of archiveParsed.locales) locales.set(id, loc);
    for (const [id, it] of archiveParsed.items) {
      if (rawItemsMap.has(id)) {
        addErr(2, 'duplicate-archive-item', id, `Item "${id}" exists in both roadmap.toml and roadmap.archive.toml`, formatLocale(loc));
      } else {
        if (!it.closed) addErr(7, 'archive-open-item', id, `Archived item "${id}" is not closed`, formatLocale(loc));
        rawItemsMap.set(id, it);
      }
    }
  }

  const explicitLines = mainParsed.lines.length > 0;
  if (explicitLines && meta.current_phase !== undefined) {
    addErr(9, 'roadmap-current-phase-with-lines', 'roadmap.current_phase', `Plan defines [[line]] tables, so top-level roadmap.current_phase ("${meta.current_phase}") must be absent`);
  }

  const lines = explicitLines
    ? mainParsed.lines.map((l) => ({ ...l, title: l.title || l.id, platforms: Array.isArray(l.platforms) ? l.platforms : [] }))
    : [{ id: 'plan', title: 'Phases', current_phase: meta.current_phase || null, platforms: [], rolling: false }];
  const lineById = new Map(lines.map((l) => [l.id, l]));

  const mergedPhases = [
    ...(archiveParsed ? archiveParsed.phases : []),
    ...mainParsed.phases,
  ].map((p) => ({ ...p, line: explicitLines ? p.line : 'plan', title: p.title || p.id }));
  const phaseById = new Map();
  for (const ph of mergedPhases) {
    if (phaseById.has(ph.id)) addErr(3, 'duplicate-phase', ph.id, `Duplicate phase id "${ph.id}"`);
    phaseById.set(ph.id, ph);
    if (ph.target !== undefined && !TARGET_PATTERN.test(String(ph.target))) {
      addErr(6, 'invalid-phase-target', ph.id, `Phase "${ph.id}" target "${ph.target}" must be YYYY-QN or YYYY-MM`);
    }
    if (explicitLines && (!ph.line || !lineById.has(ph.line))) {
      addErr(4, 'unknown-line', ph.id, `Phase "${ph.id}" names unknown line "${ph.line || ''}"`);
    }
  }

  for (const line of lines) {
    const peers = mergedPhases.filter((p) => p.line === line.id);
    if (line.rolling && peers.length) addErr(9, 'rolling-line-has-phases', line.id, `Rolling line "${line.id}" cannot have phases`);
    const curIdx = peers.findIndex((p) => p.id === line.current_phase);
    if (!line.rolling && peers.length && curIdx < 0) {
      if (line.current_phase) addErr(4, 'unknown-current-phase', line.id, `current_phase "${line.current_phase}" is not a phase on line "${line.id}"`);
    }
    peers.forEach((p, idx) => {
      if (curIdx < 0) p.horizon = p.ended || p.released ? 'past' : 'later';
      else if (idx < curIdx) p.horizon = 'past';
      else if (idx === curIdx) p.horizon = 'now';
      else if (idx === curIdx + 1) p.horizon = 'next';
      else p.horizon = 'later';
    });
  }

  const areas = (mainParsed.areas || []).map((a) => ({ ...a, title: a.title || a.id }));
  const areaById = new Map(areas.map((a) => [a.id, a]));
  const personas = [...(mainParsed.personas || [])].sort((a, b) => (a.priority ?? 1e9) - (b.priority ?? 1e9));
  const useCases = (mainParsed.useCases || []).map((u) => ({ ...u, items: [], state: 'unserved' }));
  const useCaseById = new Map(useCases.map((u) => [u.id, u]));

  // Read Git trailer commits (cached by HEAD sha)
  const gitInfo = await readRepoTrailerCommits(entry.dirPath, meta.id);

  // Normalize items
  const items = [];
  for (const [id, rawIt] of rawItemsMap) {
    const locObj = locales.get(id) || null;
    const locStr = formatLocale(locObj);
    if (locObj?.spans?.length > 1) {
      addWarn(2, 'non-contiguous-item', id, `Item "${id}" spans ${locObj.spans.length} non-contiguous TOML blocks (${locStr})`, locStr);
    }
    if (!ID_PATTERN.test(id)) {
      addErr(3, 'invalid-id', id, `Item id "${id}" (${id.length} chars) exceeds 2-40 char lowercase/digit/hyphen pattern`, locStr);
    }
    if (rawIt.area && !areaById.has(rawIt.area)) {
      addErr(4, 'unknown-area', id, `Item "${id}" names unknown area "${rawIt.area}"`, locStr);
    }
    if (rawIt.phase && rawIt.ships) {
      addErr(10, 'phase-and-ships', id, `Item "${id}" cannot have both phase and ships`, locStr);
    }

    const rawShips = rawIt.phase ? [{ phase: rawIt.phase }] : Array.isArray(rawIt.ships) ? rawIt.ships : [];
    const placements = [];
    for (const sh of rawShips) {
      if (!sh || typeof sh !== 'object') continue;
      const ph = sh.phase ? phaseById.get(sh.phase) : null;
      if (sh.phase && !ph) { addErr(4, 'unknown-phase', id, `Item "${id}" names unknown phase "${sh.phase}"`, locStr); continue; }
      const ln = lineById.get(ph ? ph.line : sh.line);
      if (!ln) { addErr(4, 'unknown-line', id, `Item "${id}" names unknown line "${sh.line || ph?.line}"`, locStr); continue; }
      const wait = sh.with ? phaseById.get(sh.with) : null;
      if (sh.with && !wait) addErr(4, 'unknown-with-phase', id, `Item "${id}" with names unknown phase "${sh.with}"`, locStr);
      const platforms = Array.isArray(sh.platforms) ? sh.platforms : ln.platforms;
      placements.push({
        phase: ph?.id || null,
        phaseTitle: ph?.title || null,
        line: ln.id,
        lineTitle: ln.title,
        platforms,
        horizon: ph?.horizon || wait?.horizon || 'now',
        withLabel: wait ? `${lineById.get(wait.line)?.title || wait.line} ${wait.title}` : null,
      });
    }

    if (rawIt.closed && typeof rawIt.closed === 'object') {
      const res = rawIt.closed.resolution;
      if (Object.hasOwn(RESOLUTIONS, res)) {
        for (const reqField of RESOLUTIONS[res]) {
          if (!rawIt.closed[reqField]) addErr(7, 'missing-resolution-field', id, `Item "${id}" closed as "${res}" requires "${reqField}"`, locStr);
        }
      } else {
        addErr(7, 'invalid-resolution', id, `Item "${id}" has unknown closed.resolution "${res}"`, locStr);
      }
      if (rawIt.closed.superseded_by && !String(rawIt.closed.superseded_by).includes(':') && !rawItemsMap.has(rawIt.closed.superseded_by)) {
        addErr(4, 'unknown-superseded-by', id, `Item "${id}" superseded_by names unknown item "${rawIt.closed.superseded_by}"`, locStr);
      }
    }
    if (rawIt.parked && rawIt.closed) addErr(8, 'parked-and-closed', id, `Item "${id}" is both parked and closed`, locStr);
    for (const rel of Array.isArray(rawIt.relates) ? rawIt.relates : []) {
      if (typeof rel === 'string' && !rel.includes(':') && !rawItemsMap.has(rel)) {
        addErr(4, 'unknown-relates', id, `Item "${id}" relates to unknown item "${rel}"`, locStr);
      }
    }
    for (const dep of Array.isArray(rawIt.depends_on) ? rawIt.depends_on : []) {
      if (typeof dep === 'string' && !dep.includes(':') && !rawItemsMap.has(dep)) {
        addErr(4, 'unknown-depends-on', id, `Item "${id}" depends_on unknown item "${dep}"`, locStr);
      }
    }

    const commitRows = gitInfo.byItem.get(id) || [];
    const workRows = commitRows.filter((c) => !c.planEdit);
    const authoredShas = new Set(
      (Array.isArray(rawIt.receipt) ? rawIt.receipt : [])
        .filter((r) => r?.kind === 'commit' && typeof r.ref === 'string')
        .map((r) => r.ref.trim().slice(0, 7).toLowerCase()),
    );
    const trailerReceipts = commitRows
      .filter((c) => c.criterion && !authoredShas.has(c.hash.slice(0, 7).toLowerCase()))
      .map((c) => ({
        criterion: c.criterion,
        kind: 'commit',
        ref: c.shortHash,
        at: c.date,
        by: 'git-trailer',
        fromTrailer: true,
      }));

    let lastActivityAt = workRows[0]?.date || null;
    for (const r of Array.isArray(rawIt.receipt) ? rawIt.receipt : []) {
      const d = typeof r?.at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(r.at) ? r.at.slice(0, 10) : null;
      if (d && (!lastActivityAt || d > lastActivityAt)) lastActivityAt = d;
    }

    const item = {
      ...rawIt,
      id,
      title: String(rawIt.title || id),
      placements,
      horizon: itemHorizon(placements),
      parts: [],
      trailerReceipts,
      commits: commitRows,
      workCommitCount: workRows.length,
      lastActivityAt,
      locale: locObj ? {
        relFile: locObj.rel_file,
        startLine: locObj.start_line,
        endLine: locObj.end_line,
        spans: locObj.spans,
        short: locStr,
        deeplink: locObj.deeplink,
      } : null,
    };
    item.waiting_on = waitingOf(rawIt.waiting_on, gitInfo.ownerName);
    item.stateLabel = stateLabel(item, { workCommits: workRows.length });
    item.criteria = criterionResults(item);
    item.ahead = aheadOf(item);
    items.push(item);
  }

  // Link parent/parts & inherit area from parent epic
  const itemById = new Map(items.map((i) => [i.id, i]));
  for (const item of items) {
    if (item.parent) {
      const p = itemById.get(item.parent);
      if (p) p.parts.push(item.id);
      else addWarn(4, 'unknown-parent', item.id, `Item "${item.id}" names unknown parent "${item.parent}"`, item.locale?.short);
    }
  }
  for (const item of items) {
    item.stage = stageOf(item);
    if (!item.area && item.parent) {
      const seen = new Set([item.id]);
      for (let p = itemById.get(item.parent); p && !seen.has(p.id); p = itemById.get(p.parent)) {
        seen.add(p.id);
        if (p.area) { item.area = p.area; item.areaFrom = p.id; break; }
      }
    }
    for (const ucId of Array.isArray(item.use_cases) ? item.use_cases : []) {
      const uc = useCaseById.get(ucId);
      if (uc) uc.items.push(item.id);
    }
  }
  for (const uc of useCases) {
    const mine = uc.items.map((id) => itemById.get(id)).filter(Boolean);
    const live = mine.filter((i) => !i.closed || i.closed.resolution === 'done');
    uc.state = live.some((i) => i.closed) ? 'served' : live.some((i) => i.stateLabel === 'In progress') ? 'in progress' : live.length ? 'planned' : 'unserved';
  }

  // Area summaries (WIP & >7d staleness measured against HEAD date)
  const asOf = gitInfo.headDate || new Date().toISOString().slice(0, 10);
  const areaSummaries = areas.map((area) => {
    const isEpicWithParts = (i) => i.kind === 'epic' && i.parts.length > 0;
    const slices = items.filter((i) => i.area === area.id && !isEpicWithParts(i));
    const open = slices.filter((i) => !i.closed);
    const inProgress = open.filter((i) => i.stateLabel === 'In progress');
    const staleIds = inProgress
      .filter((i) => !i.lastActivityAt || Math.round((Date.parse(asOf) - Date.parse(i.lastActivityAt)) / 86400000) > STALE_AREA_DAYS)
      .map((i) => i.id);
    const over = area.wip ? Math.max(0, inProgress.length - area.wip) : 0;
    return {
      ...area,
      counts: {
        inProgress: inProgress.length,
        stale: staleIds.length,
        overLimit: over,
        waiting: open.filter((i) => i.stateLabel === 'Waiting').length,
        slipped: open.filter((i) => i.stateLabel === 'Slipped').length,
        openQueue: open.filter((i) => i.stateLabel === 'Open').length,
        backlogged: open.filter((i) => i.stateLabel === 'Backlogged').length,
        parked: open.filter((i) => i.stateLabel === 'Parked').length,
        shipped: slices.filter((i) => i.closed?.resolution === 'done').length,
      },
      staleIds,
    };
  });

  // Join live release-train state if repo has `.git/release-train/`
  let trainSummary = null;
  if (includeTrains && entry.hasTrain) {
    try {
      const ts = await readTrainState(entry.dirPath);
      if (ts) {
        trainSummary = {
          health: ts.health,
          active: Boolean(ts.train?.active),
          state: ts.train?.active ? ts.train.state : 'idle',
          queued: ts.queue?.length || 0,
          riding: ts.riding?.length || 0,
          held: ts.held?.length || 0,
          stagingCommit: ts.staging?.commit || null,
        };
        const attach = (list, bucket) => {
          for (const br of list || []) {
            for (const tok of br.roadmapItems || []) {
              const [tokPlan, tokItem] = tok.includes('/') ? tok.split('/', 2) : [meta.id, tok];
              if (tokPlan !== meta.id) continue;
              const target = itemById.get(tokItem);
              if (!target) continue;
              if (!target.trainBranches) target.trainBranches = [];
              target.trainBranches.push({
                bucket,
                branch: br.branch,
                head: br.head,
                session: br.session || null,
                reason: br.reason || null,
                at: br.heldAt || br.at || null,
              });
            }
          }
        };
        attach(ts.riding, 'riding');
        attach(ts.queue, 'queued');
        attach(ts.held, 'held');
      }
    } catch {}
  }

  return {
    repo: entry.repo,
    source: entry.planPath,
    archiveSource: entry.archivePath,
    status: 'ok',
    format: 'roadmaip',
    id: meta.id,
    title: meta.title,
    covers: meta.covers || null,
    openSource: Boolean(meta.open_source),
    git: { head: gitInfo.head ? gitInfo.head.slice(0, 8) : null, branch: gitInfo.branch, asOf },
    train: trainSummary,
    lines,
    phases: mergedPhases,
    areas: areaSummaries,
    personas,
    useCases,
    references: Array.isArray(meta.reference) ? meta.reference : [],
    items,
    validation: { errors, warnings },
  };
}

export function buildDependencyGraph(plans) {
  const nodes = new Map();
  const issues = [];
  const satisfied = (it) => it.closed?.resolution === 'done' || (!it.closed && it.state === 'shipped');

  for (const plan of plans) {
    if (plan.status !== 'ok') continue;
    for (const item of plan.items) {
      const key = `${plan.repo}::${item.id}`;
      nodes.set(key, { key, plan, item, requires: [], enables: [], missing: [] });
    }
  }

  for (const node of nodes.values()) {
    const deps = Array.isArray(node.item.depends_on) ? [...new Set(node.item.depends_on)] : [];
    for (const ref of deps) {
      if (typeof ref !== 'string' || !ref) continue;
      const sep = ref.includes(':') ? ref.indexOf(':') : ref.indexOf('/');
      const wantPlan = sep < 0 ? null : ref.slice(0, sep);
      const wantId = sep < 0 ? ref : ref.slice(sep + 1);
      const matches = [...nodes.values()].filter((n) =>
        n.item.id === wantId && (wantPlan === null ? n.plan.repo === node.plan.repo : n.plan.id === wantPlan && !n.plan.duplicateOf),
      );
      if (matches.length === 1) {
        node.requires.push(matches[0].key);
        matches[0].enables.push(node.key);
      } else {
        const reason = matches.length > 1 ? 'ambiguous project/item' : 'missing prerequisite';
        node.missing.push({ ref, reason });
        issues.push({ repo: node.plan.repo, item: node.item.id, ref, reason });
      }
    }
  }

  const reachable = (startKey, dir) => {
    const seen = new Set();
    const stack = [...(nodes.get(startKey)?.[dir] || [])];
    while (stack.length) {
      const k = stack.pop();
      if (seen.has(k)) continue;
      seen.add(k);
      stack.push(...(nodes.get(k)?.[dir] || []));
    }
    return seen;
  };

  const cycleKeys = new Set();
  for (const k of nodes.keys()) {
    if (reachable(k, 'requires').has(k)) cycleKeys.add(k);
  }

  const summarizeNode = (key) => {
    const n = nodes.get(key);
    return n ? { repo: n.plan.repo, planId: n.plan.id, id: n.item.id, title: n.item.title, state: n.item.stateLabel } : null;
  };

  const byNode = new Map();
  const crossPlanEdges = [];
  for (const [key, node] of nodes) {
    const up = reachable(key, 'requires');
    const down = reachable(key, 'enables');
    up.delete(key);
    down.delete(key);
    const blockers = [...up].filter((k) => !satisfied(nodes.get(k).item)).map(summarizeNode).filter(Boolean);
    const unlocked = [...down].filter((k) => {
      const t = nodes.get(k).item;
      if (satisfied(t) || t.closed || t.parked || t.waiting_on || t.not_before) return false;
      const chain = reachable(k, 'requires');
      if ([...chain, k].some((ck) => cycleKeys.has(ck) || nodes.get(ck).missing.length)) return false;
      return [...chain].every((ck) => ck === key || satisfied(nodes.get(ck).item));
    }).map(summarizeNode).filter(Boolean);

    const dependsOn = node.requires.map(summarizeNode).filter(Boolean);
    const selfSummary = summarizeNode(key);
    for (const dep of dependsOn) {
      if (dep.repo !== node.plan.repo) {
        crossPlanEdges.push({ from: selfSummary, to: dep });
      }
    }

    byNode.set(key, {
      dependsOn,
      enables: [...new Set(node.enables)].map(summarizeNode).filter(Boolean),
      blockers,
      unlocked,
      missing: node.missing,
      inCycle: cycleKeys.has(key),
    });
  }

  return { byNode, crossPlanEdges, issues, cycleCount: cycleKeys.size };
}

function summarizePlanRow(plan) {
  if (plan.status !== 'ok') {
    return {
      repo: plan.repo,
      id: plan.id,
      title: plan.title || plan.repo,
      status: 'invalid',
      format: plan.format,
      error: plan.error,
      counts: { total: 0, open: 0, closed: 0, inProgress: 0, waiting: 0, waitingOther: 0, aheadReady: 0, unstated: 0, slipped: 0, errors: plan.validation?.errors?.length || 1, warnings: 0 },
      currentPhases: [],
      train: null,
    };
  }
  const open = plan.items.filter((i) => !i.closed);
  const waitingAll = open.filter((i) => i.waiting_on);
  const waiting = waitingAll.filter((i) => i.waiting_on.onOwner);
  const aheadReady = open.filter((i) => i.ahead?.ready);
  const unstated = open.filter((i) => i.ahead?.unstated.length && !i.ahead.outcome.length);
  const slipped = open.filter((i) => i.stateLabel === 'Slipped');
  const inProgress = open.filter((i) => i.stateLabel === 'In progress');
  const overWip = (plan.areas || []).filter((a) => a.counts.overLimit > 0).length;

  const currentPhases = (plan.lines || []).map((line) => {
    const nowPhase = (plan.phases || []).find((p) => p.line === line.id && p.horizon === 'now');
    if (!nowPhase) return null;
    const openInNow = open.filter((i) => (i.placements || []).some((pl) => pl.phase === nowPhase.id)).length;
    return { line: line.title, phase: nowPhase.title, open: openInNow };
  }).filter(Boolean);

  return {
    repo: plan.repo,
    id: plan.id,
    title: plan.title,
    status: 'ok',
    format: plan.format,
    duplicateOf: plan.duplicateOf || null,
    git: plan.git || null,
    train: plan.train || null,
    currentPhases,
    counts: {
      total: plan.items.length,
      open: open.length,
      closed: plan.items.length - open.length,
      inProgress: inProgress.length,
      waiting: waiting.length,
      waitingOther: waitingAll.length - waiting.length,
      aheadReady: aheadReady.length,
      unstated: unstated.length,
      slipped: slipped.length,
      overWip,
      errors: plan.validation.errors.length,
      warnings: plan.validation.warnings.length,
    },
  };
}

export function computePortfolioHealth(canonicalSummaries, brokenPlans) {
  const broken = brokenPlans.length;
  const sum = (key) => canonicalSummaries.reduce((n, p) => n + (p.counts[key] || 0), 0);
  const counts = {
    broken,
    specErrors: sum('errors'),
    waiting: sum('waiting'),
    waitingOther: sum('waitingOther'),
    ahead: sum('aheadReady'),
    unstated: sum('unstated'),
    slipped: sum('slipped'),
    inProgress: sum('inProgress'),
  };
  if (broken > 0 || counts.specErrors > 0) return { level: 'red', code: broken > 0 ? 'invalid-plans' : 'spec-errors', ...counts };
  // Amber asks the owner to act: someone else's answer or an unrecorded result does not.
  if (counts.waiting > 0 || counts.ahead > 0 || counts.slipped > 0) return { level: 'amber', code: 'needs-triage', ...counts };
  if (counts.inProgress > 0) return { level: 'blue', code: 'active', ...counts };
  return { level: 'green', code: 'clean', ...counts };
}

export async function buildPortfolioSnapshot(corpusRoot, { wantedRepo = null } = {}) {
  const entries = discoverPlanRepos(corpusRoot);
  const loaded = await Promise.all(
    entries.map((e) => loadSingleRepoPlan(e, { includeTrains: !wantedRepo || e.repo === wantedRepo })),
  );

  // Identify duplicate `roadmap.id` checkouts (prefer repo folder matching `plan.id`)
  const byPlanId = new Map();
  for (const p of loaded) {
    if (p.status !== 'ok' || !p.id) continue;
    const key = p.id.toLowerCase();
    if (!byPlanId.has(key)) byPlanId.set(key, []);
    byPlanId.get(key).push(p);
  }
  for (const [, group] of byPlanId) {
    if (group.length <= 1) continue;
    const canonical = group.find((p) => path.basename(p.repo).toLowerCase() === p.id.toLowerCase()) || group[0];
    for (const p of group) {
      if (p !== canonical) {
        p.duplicateOf = canonical.repo;
        p.validation.warnings.push({
          rule: 3,
          code: 'duplicate-checkout',
          subject: p.id,
          message: `Shares roadmap.id "${p.id}" with canonical checkout "${canonical.repo}"`,
        });
      }
    }
  }

  const graph = buildDependencyGraph(loaded.filter((p) => !p.duplicateOf));

  if (wantedRepo) {
    const target = loaded.find((p) => p.repo === wantedRepo);
    if (!target) return null;
    if (target.status === 'ok') {
      for (const item of target.items) {
        const depInfo = graph.byNode.get(`${target.repo}::${item.id}`);
        if (depInfo) item.dependencies = depInfo;
      }
    }
    return {
      contract: PLANS_CONTRACT,
      generatedAt: new Date().toISOString(),
      plan: target,
      summary: summarizePlanRow(target),
    };
  }

  const summaries = loaded.map(summarizePlanRow);
  const canonicalSummaries = summaries.filter((s) => s.status === 'ok' && !s.duplicateOf);
  const duplicateSummaries = summaries.filter((s) => s.status === 'ok' && s.duplicateOf);
  const brokenPlans = summaries.filter((s) => s.status === 'invalid');

  // Collect portfolio-wide owner triage items from canonical plans
  const waitingItems = [];
  const waitingOtherItems = [];
  const aheadItems = [];
  const unstatedItems = [];
  const slippedItems = [];

  for (const p of loaded) {
    if (p.status !== 'ok' || p.duplicateOf) continue;
    for (const item of p.items) {
      if (item.closed) continue;
      const base = {
        repo: p.repo,
        planId: p.id,
        planTitle: p.title,
        id: item.id,
        title: item.title,
        area: item.area || null,
        kind: item.kind || null,
        state: item.stateLabel,
        stage: item.stage,
        locale: item.locale?.short || null,
        startLine: item.locale?.startLine || null,
        endLine: item.locale?.endLine || null,
      };
      if (item.waiting_on) {
        (item.waiting_on.onOwner ? waitingItems : waitingOtherItems).push({ ...base, waitingOn: item.waiting_on });
      }
      if (item.ahead && !item.ahead.outcome.length) {
        (item.ahead.ready ? aheadItems : unstatedItems).push({ ...base, ahead: item.ahead, criteriaCount: item.criteria.length });
      }
      if (item.stateLabel === 'Slipped') {
        slippedItems.push({ ...base, placements: item.placements });
      }
    }
  }

  // Sort projects: attention / active work first, then alphabetical
  canonicalSummaries.sort((a, b) =>
    (b.counts.waiting + b.counts.aheadReady + b.counts.slipped + b.counts.errors)
      - (a.counts.waiting + a.counts.aheadReady + a.counts.slipped + a.counts.errors)
    || b.counts.inProgress - a.counts.inProgress
    || a.title.localeCompare(b.title),
  );

  const health = computePortfolioHealth(canonicalSummaries, brokenPlans);

  return {
    contract: PLANS_CONTRACT,
    root: path.resolve(corpusRoot),
    generatedAt: new Date().toISOString(),
    health,
    plans: canonicalSummaries,
    duplicates: duplicateSummaries,
    broken: brokenPlans,
    crossPlanEdges: graph.crossPlanEdges,
    triage: {
      waiting: waitingItems,
      waitingOther: waitingOtherItems,
      ahead: aheadItems,
      unstated: unstatedItems,
      slipped: slippedItems,
    },
  };
}

export async function readPlanDocumentSlot(corpusRoot, { repo, item: itemId, slot }) {
  const entries = discoverPlanRepos(corpusRoot);
  const entry = entries.find((e) => e.repo === repo);
  if (!entry) {
    const err = new Error(`Unknown plan repository: ${repo}`);
    err.status = 404;
    throw err;
  }
  const plan = await loadSingleRepoPlan(entry, { includeTrains: false });
  if (plan.status !== 'ok') {
    const err = new Error(plan.error || 'Plan is unreadable');
    err.status = 400;
    throw err;
  }
  const item = plan.items.find((i) => i.id === itemId);
  if (!item) {
    const err = new Error(`Unknown item: ${itemId}`);
    err.status = 404;
    throw err;
  }

  let ref = null;
  if (slot === 'spec') ref = item.spec;
  else if (typeof slot === 'string' && slot.startsWith('doc:')) {
    const idx = Number(slot.slice(4));
    if (Number.isInteger(idx) && idx >= 0 && Array.isArray(item.docs)) ref = item.docs[idx];
  } else if (typeof slot === 'string' && slot.startsWith('receipt:')) {
    const idx = Number(slot.slice(8));
    const r = Number.isInteger(idx) && idx >= 0 ? item.receipt?.[idx] : null;
    if (r?.kind === 'document') ref = r.ref;
  }

  if (ref == null || ref === '') {
    const err = new Error(`Unknown document slot: ${slot}`);
    err.status = 404;
    throw err;
  }
  if (typeof ref !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(ref)) {
    const err = new Error('No local document reference for this slot');
    err.status = 400;
    throw err;
  }
  const cleanRef = ref.split('#')[0];
  const repoReal = fs.realpathSync(entry.dirPath);
  let targetReal;
  try {
    targetReal = fs.realpathSync(path.resolve(repoReal, cleanRef));
  } catch (e) {
    const err = new Error(e.code === 'ENOENT' ? `Document not found: ${cleanRef}` : 'Unable to resolve document');
    err.status = e.code === 'ENOENT' ? 404 : 403;
    throw err;
  }
  const rel = path.relative(repoReal, targetReal);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    const err = new Error('Document lies outside the project repository');
    err.status = 403;
    throw err;
  }
  if (!DOC_EXTS.has(path.extname(targetReal).toLowerCase())) {
    const err = new Error('Unsupported document extension for text preview');
    err.status = 400;
    throw err;
  }
  const { text, size } = readBoundedFileSync(targetReal, MAX_DOC_BYTES);
  return { repo, item: itemId, slot, ref, bytes: size, text };
}
