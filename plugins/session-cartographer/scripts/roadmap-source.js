#!/usr/bin/env node
/**
 * roadmap-source.js — Project roadmaip `roadmap.toml` (and sibling `roadmap.archive.toml`)
 * items into Session Cartographer with exact `file://...#Lstart-Lend` line-range locales.
 *
 * Zero external npm dependencies (plugin ships no node_modules).
 *
 * Usage:
 *   node scripts/roadmap-source.js                          dry run across CARTOGRAPHER_DEV_DIR
 *   node scripts/roadmap-source.js --write                  append changed items + index + checkpoint
 *   node scripts/roadmap-source.js --project-dir <dir> [--write]   single repository
 *   node scripts/roadmap-source.js --locate <dir> <item-id> print relFile#Lstart-Lend and file:// deeplink
 *   Options: --full, --no-semantic, --json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { appendJsonl } from './jsonl-lock.js';
import { isNonProject } from './non-projects.js';
import { flattenSummary } from './build-prompt-history.js';

const HERE = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const HOME = os.homedir();

export const PROVIDER = 'roadmaip';
export const SALIENCE_OPEN = 0.75;
export const SALIENCE_CLOSED = 0.45;
const SUMMARY_MAX = 260;
const DESCRIPTION_MAX = 2400;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function unescapeBasicToml(raw) {
  return raw.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[btnfr"\\]|[\t ]*\r?\n[\t \r\n]*)/g, (m, seq) => {
    if (seq[0] === 'u' || seq[0] === 'U') return String.fromCodePoint(Number.parseInt(seq.slice(1), 16));
    if (seq === 'b') return '\b';
    if (seq === 't') return '\t';
    if (seq === 'n') return '\n';
    if (seq === 'f') return '\f';
    if (seq === 'r') return '\r';
    if (seq === '"') return '"';
    if (seq === '\\') return '\\';
    // TOML line-ending backslash trims newline and following whitespace
    return '';
  });
}

function parseTomlScalar(expr) {
  const s = expr.trim();
  if (!s) return '';
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    let body = s.slice(3, -3);
    if (body.startsWith('\r\n')) body = body.slice(2);
    else if (body.startsWith('\n')) body = body.slice(1);
    return unescapeBasicToml(body);
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) {
    let body = s.slice(3, -3);
    if (body.startsWith('\r\n')) body = body.slice(2);
    else if (body.startsWith('\n')) body = body.slice(1);
    return body;
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeBasicToml(s.slice(1, -1));
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (s.startsWith('[') && s.endsWith(']')) return parseTomlArray(s.slice(1, -1));
  if (s.startsWith('{') && s.endsWith('}')) return parseTomlInlineTable(s.slice(1, -1));
  return s;
}

function splitTopLevel(inner, sep = ',') {
  const parts = [];
  let buf = '';
  let depthBracket = 0;
  let depthBrace = 0;
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      buf += ch;
      if (quote === '"' && ch === '\\') {
        if (i + 1 < inner.length) buf += inner[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '#') {
      while (i < inner.length && inner[i] !== '\n') i++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
    if (ch === sep && depthBracket === 0 && depthBrace === 0) {
      if (buf.trim()) parts.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function parseTomlArray(inner) {
  return splitTopLevel(inner, ',').map(parseTomlScalar);
}

function parseTomlInlineTable(inner) {
  const obj = {};
  for (const entry of splitTopLevel(inner, ',')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const k = entry.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    obj[k] = parseTomlScalar(entry.slice(eq + 1));
  }
  return obj;
}

function stripTrailingComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if ((quote === '"' || quote === '"""') && ch === '\\') { i++; continue; }
      if (quote.length === 3 && line.startsWith(quote, i)) { i += 2; quote = null; continue; }
      if (quote.length === 1 && ch === quote) { quote = null; continue; }
      continue;
    }
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) { quote = line.slice(i, i + 3); i += 2; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function expressionBalance(expr) {
  let bracket = 0;
  let brace = 0;
  let multi = null;
  let single = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (multi) {
      if (multi === '"""' && ch === '\\') { i++; continue; }
      if (expr.startsWith(multi, i)) {
        i += 2;
        while (i + 1 < expr.length && expr[i + 1] === multi[0]) i++;
        multi = null;
      }
      continue;
    }
    if (single) {
      if (single === '"' && ch === '\\') { i++; continue; }
      if (ch === single) single = null;
      continue;
    }
    if (ch === '#') {
      while (i < expr.length && expr[i] !== '\n') i++;
      continue;
    }
    if (expr.startsWith('"""', i) || expr.startsWith("'''", i)) { multi = expr.slice(i, i + 3); i += 2; continue; }
    if (ch === '"' || ch === "'") { single = ch; continue; }
    if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}') brace--;
  }
  return { complete: !multi && !single && bracket <= 0 && brace <= 0, inMulti: Boolean(multi) };
}

/**
 * Parse a roadmaip TOML file into roadmap metadata, lines, phases, items, and exact
 * 1-based [startLine, endLine] locales for every `[item.<id>]` block.
 */
export function parseRoadmapFile(content, filePath) {
  const absFile = path.resolve(filePath);
  const relFile = path.basename(absFile);
  const baseUrl = pathToFileURL(absFile).href;
  const rawLines = String(content || '').split(/\r?\n/);

  const roadmap = {};
  const references = [];
  const lines = [];
  const phases = [];
  const areas = [];
  const personas = [];
  const useCases = [];
  const extraTopKeys = [];
  let schema;
  const items = new Map();
  const locales = new Map();

  let currentTarget = null;
  let activeTop = true;
  let activeItemId = null;
  let activeStart = 0;
  let lastNonBlank = 0;

  let pendingKey = null;
  let pendingExpr = '';

  const closeActive = () => {
    if (!activeItemId) return;
    const endLine = Math.max(activeStart, lastNonBlank);
    const prev = locales.get(activeItemId);
    if (!prev) {
      locales.set(activeItemId, {
        file: absFile,
        rel_file: relFile,
        start_line: activeStart,
        end_line: endLine,
        spans: [{ start_line: activeStart, end_line: endLine }],
        deeplink: `${baseUrl}#L${activeStart}-L${endLine}`,
      });
    } else {
      // Non-contiguous subtable (e.g., [[item.x.receipt]] pasted below other items):
      // keep start_line/end_line bounded to the primary block and record every span.
      prev.spans.push({ start_line: activeStart, end_line: endLine });
      prev.extra_spans = prev.spans.slice(1);
      prev.deeplink = `${baseUrl}#${prev.spans.map((s) => `L${s.start_line}-L${s.end_line}`).join(',')}`;
    }
    activeItemId = null;
  };

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = rawLines[idx];

    if (pendingKey !== null) {
      if (rawLine.trim()) lastNonBlank = lineNo;
      pendingExpr += '\n' + rawLine;
      const bal = expressionBalance(pendingExpr);
      if (bal.complete) {
        if (currentTarget) currentTarget[pendingKey] = parseTomlScalar(pendingExpr);
        pendingKey = null;
        pendingExpr = '';
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[')) {
      const hm = /^(\[\[?)([^\]]+?)(\]\]?)\s*(?:#.*)?$/.exec(trimmed);
      if (hm && hm[1].length === hm[3].length) {
        activeTop = false;
        const isArrayTable = hm[1] === '[[';
        const header = hm[2].trim();
        const itemMatch = /^item\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.([A-Za-z0-9_.-]+))?$/.exec(header);
        if (itemMatch) {
          const itemId = itemMatch[1] ?? itemMatch[2] ?? itemMatch[3];
          const subKey = itemMatch[4] || null;
          if (itemId !== activeItemId) {
            closeActive();
            activeItemId = itemId;
            activeStart = lineNo;
          }
          lastNonBlank = lineNo;
          if (!items.has(itemId)) items.set(itemId, { id: itemId });
          const itemObj = items.get(itemId);
          if (!subKey) {
            currentTarget = itemObj;
          } else if (isArrayTable) {
            if (!Array.isArray(itemObj[subKey])) itemObj[subKey] = [];
            const entry = {};
            itemObj[subKey].push(entry);
            currentTarget = entry;
          } else {
            if (!itemObj[subKey] || typeof itemObj[subKey] !== 'object') itemObj[subKey] = {};
            currentTarget = itemObj[subKey];
          }
        } else {
          closeActive();
          if (header === 'roadmap' && !isArrayTable) {
            currentTarget = roadmap;
          } else if (header === 'roadmap.reference' && isArrayTable) {
            const entry = {};
            references.push(entry);
            currentTarget = entry;
          } else if (header === 'line' && isArrayTable) {
            const entry = {};
            lines.push(entry);
            currentTarget = entry;
          } else if (header === 'phase' && isArrayTable) {
            const entry = {};
            phases.push(entry);
            currentTarget = entry;
          } else if (header === 'area' && isArrayTable) {
            const entry = {};
            areas.push(entry);
            currentTarget = entry;
          } else if (header === 'persona' && isArrayTable) {
            const entry = {};
            personas.push(entry);
            currentTarget = entry;
          } else if (header === 'use_case' && isArrayTable) {
            const entry = {};
            useCases.push(entry);
            currentTarget = entry;
          } else {
            const topName = header.split('.')[0];
            if (!extraTopKeys.includes(topName)) extraTopKeys.push(topName);
            currentTarget = null;
          }
        }
        continue;
      }
    }

    if (activeItemId) lastNonBlank = lineNo;
    if (!currentTarget && !activeTop) continue;

    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    if (!key || key.includes(' ')) continue;
    const rhsRaw = rawLine.slice(eq + 1);
    const bal = expressionBalance(rhsRaw);
    if (bal.complete) {
      const val = parseTomlScalar(stripTrailingComment(rhsRaw));
      if (activeTop) {
        if (key === 'schema') schema = val;
        else if (!extraTopKeys.includes(key)) extraTopKeys.push(key);
      } else if (currentTarget) {
        currentTarget[key] = val;
      }
    } else if (currentTarget) {
      pendingKey = key;
      pendingExpr = rhsRaw;
    }
  }
  if (pendingKey !== null && currentTarget) {
    currentTarget[pendingKey] = parseTomlScalar(pendingExpr);
  }
  closeActive();

  if (references.length && !roadmap.reference) roadmap.reference = references;
  return { schema, roadmap, lines, phases, areas, personas, useCases, extraTopKeys, items, locales };
}

export function deriveStateAndStage(item, phaseHorizons, { workCommits = 0 } = {}) {
  let state = 'Backlogged';
  if (item.closed && typeof item.closed === 'object') {
    state = `Closed: ${item.closed.resolution || 'done'}`;
  } else if (item.parked) {
    state = 'Parked';
  } else if (item.waiting_on) {
    state = 'Waiting';
  } else if ((Array.isArray(item.receipt) && item.receipt.length > 0) || workCommits > 0) {
    state = 'In progress';
  } else {
    const placements = [];
    if (typeof item.phase === 'string') placements.push(phaseHorizons.get(item.phase) || 'later');
    if (Array.isArray(item.ships)) {
      for (const sh of item.ships) {
        if (sh?.phase) placements.push(phaseHorizons.get(sh.phase) || 'later');
        else if (sh?.line) placements.push(sh.with ? (phaseHorizons.get(sh.with) || 'now') : 'now');
      }
    }
    const live = placements.filter((h) => h !== 'past');
    if (live.includes('now') || live.includes('next')) state = 'Open';
    else if (placements.length && !live.length) state = 'Slipped';
  }

  let stage = 'idea';
  if (item.closed && typeof item.closed === 'object') {
    stage = item.closed.resolution === 'done' ? 'shipped' : 'closed';
  } else if (item.kind === 'epic') {
    stage = item._hasParts ? 'broken down' : 'needs breakdown';
  } else if (item.phase || (Array.isArray(item.ships) && item.ships.length)) {
    stage = 'placed';
  } else if (Array.isArray(item.done_when) && item.done_when.length) {
    stage = 'shaped';
  }
  return { state, stage };
}

function computePhaseHorizons(roadmap, lines, phases) {
  const map = new Map();
  if (lines.length) {
    const byLine = new Map();
    for (const p of phases) {
      if (!p.line) continue;
      if (!byLine.has(p.line)) byLine.set(p.line, []);
      byLine.get(p.line).push(p);
    }
    for (const line of lines) {
      const list = byLine.get(line.id) || [];
      const curIdx = list.findIndex((p) => p.id === line.current_phase);
      list.forEach((p, idx) => {
        if (curIdx < 0) map.set(p.id, p.ended || p.released ? 'past' : 'later');
        else if (idx < curIdx) map.set(p.id, 'past');
        else if (idx === curIdx) map.set(p.id, 'now');
        else if (idx === curIdx + 1) map.set(p.id, 'next');
        else map.set(p.id, 'later');
      });
    }
  } else {
    const curIdx = phases.findIndex((p) => p.id === roadmap.current_phase);
    phases.forEach((p, idx) => {
      if (curIdx < 0) map.set(p.id, p.ended || p.released ? 'past' : 'later');
      else if (idx < curIdx) map.set(p.id, 'past');
      else if (idx === curIdx) map.set(p.id, 'now');
      else if (idx === curIdx + 1) map.set(p.id, 'next');
      else map.set(p.id, 'later');
    });
  }
  return map;
}

export function loadProjectRoadmap(repoDir) {
  const mainPath = path.join(repoDir, 'roadmap.toml');
  if (!fs.existsSync(mainPath)) return null;
  const archivePath = path.join(repoDir, 'roadmap.archive.toml');
  const mainStat = fs.statSync(mainPath);
  const mainParsed = parseRoadmapFile(fs.readFileSync(mainPath, 'utf8'), mainPath);
  const items = new Map(mainParsed.items);
  const locales = new Map(mainParsed.locales);
  const phases = [...mainParsed.phases];
  let latestMtimeMs = mainStat.mtimeMs;

  if (fs.existsSync(archivePath)) {
    const archStat = fs.statSync(archivePath);
    if (archStat.mtimeMs > latestMtimeMs) latestMtimeMs = archStat.mtimeMs;
    const archParsed = parseRoadmapFile(fs.readFileSync(archivePath, 'utf8'), archivePath);
    phases.unshift(...archParsed.phases);
    for (const [id, item] of archParsed.items) {
      if (!items.has(id)) items.set(id, item);
    }
    for (const [id, loc] of archParsed.locales) {
      if (!locales.has(id)) locales.set(id, loc);
    }
  }

  for (const item of items.values()) {
    if (item.parent && items.has(item.parent)) items.get(item.parent)._hasParts = true;
  }

  const project = path.basename(repoDir);
  const planId = String(mainParsed.roadmap.id || project);
  const planTitle = String(mainParsed.roadmap.title || planId);
  const horizons = computePhaseHorizons(mainParsed.roadmap, mainParsed.lines, phases);
  const mtimeIso = new Date(Math.floor(latestMtimeMs / 1000) * 1000).toISOString().replace('.000Z', 'Z');

  const records = [];
  for (const [id, item] of items) {
    const locale = locales.get(id);
    if (!locale) continue;
    const { state, stage } = deriveStateAndStage(item, horizons);
    const title = flattenSummary(String(item.title || id));
    const area = item.area ? String(item.area) : '';
    const kind = item.kind ? String(item.kind) : 'item';
    const asked = item.asked ? flattenSummary(String(item.asked)) : '';
    const notes = item.notes ? flattenSummary(String(item.notes)) : '';
    const criteria = Array.isArray(item.done_when)
      ? item.done_when.map((c) => (c && typeof c === 'object' ? `[${c.id || '?'}] ${flattenSummary(String(c.text || ''))}` : '')).filter(Boolean)
      : [];
    const docs = [
      ...(typeof item.spec === 'string' ? [item.spec] : []),
      ...(Array.isArray(item.docs) ? item.docs.map(String) : []),
    ];
    const links = [
      ...(Array.isArray(item.depends_on) ? item.depends_on.map((d) => `depends:${d}`) : []),
      ...(Array.isArray(item.relates) ? item.relates.map((r) => `relates:${r}`) : []),
      ...(item.parent ? [`parent:${item.parent}`] : []),
    ];

    const locSpans = Array.isArray(locale.spans) && locale.spans.length
      ? locale.spans.map((s) => `L${s.start_line}-L${s.end_line}`).join(',')
      : `L${locale.start_line}-L${locale.end_line}`;
    const locShort = `${locale.rel_file}#${locSpans}`;
    const contentSig = JSON.stringify({
      title, state, stage, area, kind, asked, notes, criteria, docs, links,
      closed: item.closed || null, waiting_on: item.waiting_on || null, parked: item.parked || null,
      file: locale.rel_file, start: locale.start_line, end: locale.end_line,
    });
    const hash = sha256Hex(contentSig).slice(0, 16);
    const eventId = `plan-${sha256Hex(`${project}:${id}:${hash}`).slice(0, 12)}`;

    const head = `[roadmap:${state}] ${planId}/${id}${area ? ` (${area})` : ''}: ${title}`;
    const tail = ` | locale: ${locShort}`;
    const askedBudget = Math.max(0, SUMMARY_MAX - head.length - tail.length - 6);
    const askedSnippet = asked && askedBudget > 20 ? ` — ${asked.slice(0, askedBudget)}` : '';
    const summary = flattenSummary(`${head}${askedSnippet}${tail}`);

    const descParts = [
      `${planTitle} (${planId}/${id}) · ${state} · ${stage}${area ? ` · area:${area}` : ''} · kind:${kind}`,
      `Title: ${title}`,
      `Locale: ${locale.deeplink} (${locShort})`,
    ];
    if (asked) descParts.push(`Asked: ${asked}`);
    if (criteria.length) descParts.push(`Done when: ${criteria.join(' ; ')}`);
    if (docs.length) descParts.push(`Docs: ${docs.join(', ')}`);
    if (links.length) descParts.push(`Links: ${links.join(', ')}`);
    if (notes) descParts.push(`Notes: ${notes}`);
    const description = flattenSummary(descParts.join(' | ')).slice(0, DESCRIPTION_MAX);

    const isClosedOrParked = Boolean(item.closed || item.parked);
    const row = {
      event_id: eventId,
      timestamp: mtimeIso,
      type: 'milestone_roadmap_item',
      milestone: 'roadmap_item',
      provider: PROVIDER,
      project,
      cwd: repoDir,
      transcript_path: locale.file,
      deeplink: locale.deeplink,
      summary,
      description,
      roadmap_id: planId,
      roadmap_item: id,
      roadmap_state: state,
      roadmap_stage: stage,
      roadmap_area: area || undefined,
      roadmap_kind: kind,
      roadmap_locale: locale,
      salience: isClosedOrParked ? SALIENCE_CLOSED : SALIENCE_OPEN,
    };

    records.push({ id, hash, locale, row });
  }

  return { project, planId, repoDir, records, locales };
}

function isLinkedGitWorktree(dir) {
  try {
    return fs.lstatSync(path.join(dir, '.git')).isFile();
  } catch {
    return false;
  }
}

function canonicalRepoDir(dir) {
  const resolved = path.resolve(dir);
  try {
    const dotGit = path.join(resolved, '.git');
    if (fs.lstatSync(dotGit).isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m) {
        const gitDir = path.resolve(resolved, m[1].trim());
        const commondirFile = path.join(gitDir, 'commondir');
        if (fs.existsSync(commondirFile)) {
          const commonGit = path.resolve(gitDir, fs.readFileSync(commondirFile, 'utf8').trim());
          const parentRepo = path.dirname(commonGit);
          if (fs.existsSync(path.join(parentRepo, 'roadmap.toml'))) return parentRepo;
        }
      }
    }
  } catch {}
  return resolved;
}

function discoverProjectDirs(devRoot, singleDir = null) {
  if (singleDir) {
    const resolved = canonicalRepoDir(singleDir);
    return fs.existsSync(path.join(resolved, 'roadmap.toml')) ? [resolved] : [];
  }
  const out = [];
  if (fs.existsSync(path.join(devRoot, 'roadmap.toml')) && !isNonProject(path.basename(devRoot)) && !isLinkedGitWorktree(devRoot)) {
    out.push(devRoot);
  }
  let entries = [];
  try { entries = fs.readdirSync(devRoot, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    if (ent.name === 'worktrees' || ent.name === 'node_modules' || isNonProject(ent.name)) continue;
    const dir = path.join(devRoot, ent.name);
    if (isLinkedGitWorktree(dir)) continue;
    if (fs.existsSync(path.join(dir, 'roadmap.toml'))) out.push(dir);
  }
  return out.sort();
}

function loadState(stateFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') return parsed;
  } catch {}
  return { version: 1, items: {} };
}

function saveState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, stateFile);
}

function indexRow(row, indexer) {
  if (!indexer || !fs.existsSync(indexer)) return true;
  const payload = JSON.stringify({
    event_id: row.event_id,
    timestamp: row.timestamp,
    type: row.type,
    provider: row.provider,
    project: row.project,
    cwd: row.cwd,
    transcript_path: row.transcript_path,
    deeplink: row.deeplink,
    summary: row.summary,
    description: row.description,
    salience: row.salience,
  });
  const res = spawnSync('bash', [indexer], {
    input: payload,
    encoding: 'utf8',
    timeout: 8000,
    env: { ...process.env, PE_GATE_REJECT: '0.99' },
  });
  // Exit 0 = indexed or novelty-gated; 75 = embedder/Qdrant offline (non-fatal for JSONL corpus)
  return res.status === 0 || res.status === 75;
}

export function syncRoadmaps({
  devRoot,
  projectDir = null,
  stateFile,
  logFile,
  indexer,
  write = false,
  full = false,
  semantic = true,
}) {
  const dirs = discoverProjectDirs(devRoot, projectDir);
  const state = loadState(stateFile);
  const summary = {
    projects_scanned: dirs.length,
    items_seen: 0,
    items_changed: 0,
    rows_written: 0,
    docs_indexed: 0,
    projects: {},
  };

  for (const dir of dirs) {
    const loaded = loadProjectRoadmap(dir);
    if (!loaded) continue;
    summary.projects[loaded.project] = { seen: loaded.records.length, changed: 0 };
    for (const rec of loaded.records) {
      summary.items_seen += 1;
      const key = `${loaded.project}/${rec.id}`;
      const prior = state.items[key];
      if (!full && prior && prior.hash === rec.hash) continue;
      summary.items_changed += 1;
      summary.projects[loaded.project].changed += 1;

      if (write) {
        appendJsonl(logFile, JSON.stringify(rec.row));
        summary.rows_written += 1;
        if (semantic && indexRow(rec.row, indexer)) summary.docs_indexed += 1;
        state.items[key] = {
          hash: rec.hash,
          event_id: rec.row.event_id,
          deeplink: rec.locale.deeplink,
          rel_file: rec.locale.rel_file,
          start_line: rec.locale.start_line,
          end_line: rec.locale.end_line,
          updated_at: new Date().toISOString(),
        };
      }
    }
  }

  if (write && summary.rows_written > 0) saveState(stateFile, state);
  return summary;
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      write: { type: 'boolean', default: false },
      full: { type: 'boolean', default: false },
      'no-semantic': { type: 'boolean', default: false },
      'project-dir': { type: 'string' },
      locate: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(
      'Usage: roadmap-source.js [--write] [--project-dir <dir>] [--full] [--no-semantic] [--json]\n'
      + '       roadmap-source.js --locate <repo-dir> <item-id>\n',
    );
    return 0;
  }

  if (values.locate) {
    const [repoDir, rawId] = positionals;
    if (!repoDir || !rawId) {
      process.stderr.write('Usage: roadmap-source.js --locate <repo-dir> <item-id>\n');
      return 2;
    }
    const itemId = rawId.includes('/') ? rawId.split('/').pop() : rawId;
    const loaded = loadProjectRoadmap(path.resolve(repoDir));
    const loc = loaded?.locales.get(itemId);
    if (!loc) return 1;
    process.stdout.write(`${loc.rel_file}#L${loc.start_line}-L${loc.end_line}\t${loc.deeplink}\n`);
    return 0;
  }

  const devRoot = path.resolve(process.env.CARTOGRAPHER_DEV_DIR || path.join(HOME, 'Documents', 'dev'));
  const stateFile = process.env.CARTOGRAPHER_ROADMAP_STATE || path.join(devRoot, '.carto', 'roadmap-source-state.json');
  const logFile = process.env.CARTOGRAPHER_MILESTONES || path.join(devRoot, 'session-milestones.jsonl');
  const indexer = process.env.CARTOGRAPHER_INDEXER || path.join(HERE, 'index-event.sh');

  const res = syncRoadmaps({
    devRoot,
    projectDir: values['project-dir'] || null,
    stateFile,
    logFile,
    indexer,
    write: values.write,
    full: values.full,
    semantic: !values['no-semantic'],
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `roadmap-source: ${values.write ? 'WRITE' : 'dry run'} — ${res.projects_scanned} project(s), `
      + `${res.items_seen} item(s) seen, ${res.items_changed} changed`
      + (values.write ? `, ${res.rows_written} row(s) written, ${res.docs_indexed} indexed` : '') + '\n',
    );
  }
  return 0;
}

const invokedDirectly = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exit(main());
