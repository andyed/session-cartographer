#!/usr/bin/env node
/**
 * scripts/project-foundation.js
 *
 * Derive a project's foundational release state from recorded local evidence:
 *   1. Tracked `.roadmaip/releases.jsonl` and `release/ledger.jsonl`
 *   2. Local `.git/release-log.jsonl` deploy spool
 *   3. `roadmap.toml` lines, channels, phases (`released`), phase/item notes & receipts
 *   4. Repository version markers (`apps/capacitor/ios/app-identity.xcconfig`,
 *      `docs/store/LISTING_*.md`, `package.json`, `v*` git tags)
 *   5. Release wrapups in `session-milestones.jsonl`
 *   6. Checkout / worktree staleness against `origin/<default>` and the newest
 *      recorded release timestamp
 *
 * Never guesses. A missing `released` field on a roadmap phase never reads as
 * unshipped when other recorded evidence establishes shipment, and a platform
 * with no evidence prints `unknown` with where to look.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Evidence ranks: 5 deploy or store log and git tag, written when the release happens;
// 4 dated plan entry; 3 plan note; 2 listing or wrapup.
const RECORDED_AT_RELEASE = 5;
const DATED_PLAN_ENTRY = 4;

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };

function runGit(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: GIT_ENV,
    timeout: 4000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return r.status === 0 ? r.stdout.trim() : '';
}

function readText(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function cmpVer(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[.-]/);
  const pb = String(b || '').replace(/^v/i, '').split(/[.-]/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = Number(pa[i]), nb = Number(pb[i]);
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na - nb;
    } else {
      const sa = pa[i] || '', sb = pb[i] || '';
      if (sa !== sb) return sa.localeCompare(sb);
    }
  }
  return 0;
}

function shortDate(isoOrDate) {
  if (!isoOrDate) return null;
  const s = String(isoOrDate).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
}

function parseAsOfMs(asOf) {
  if (!asOf) return null;
  const t = Date.parse(asOf);
  return Number.isFinite(t) ? t : null;
}

// Lightweight block scanner for roadmap.toml lines, channels and phases (no external deps).
export function parseRoadmapStructure(tomlText) {
  if (!tomlText) return null;
  const lines = [];
  const phases = [];
  const channels = [];
  let roadmapId = null;

  const blocks = tomlText.split(/^(?=\[\[?(?:roadmap|line|phase|channel|area|item\b))/m);
  for (const block of blocks) {
    const head = block.split('\n', 1)[0].trim();
    const strField = key => {
      const m = new RegExp(`^${key}\\s*=\\s*"([^"\\n]*)"`, 'm').exec(block);
      return m ? m[1].trim() : null;
    };
    const arrField = key => {
      const m = new RegExp(`^${key}\\s*=\\s*\\[([^\\]]*)\\]`, 'm').exec(block);
      if (!m) return [];
      return [...m[1].matchAll(/"([^"]+)"/g)].map(x => x[1].trim());
    };
    if (head === '[roadmap]') {
      roadmapId = strField('id');
    } else if (head === '[[line]]') {
      const id = strField('id');
      if (id) {
        lines.push({
          id,
          title: strField('title') || id,
          platforms: arrField('platforms'),
          current_phase: strField('current_phase'),
          rolling: /^rolling\s*=\s*true\b/m.test(block),
        });
      }
    } else if (head === '[[channel]]') {
      const id = strField('id');
      if (id) {
        channels.push({
          id,
          title: strField('title') || id,
          line: strField('line'),
          platforms: arrField('platforms'),
          on_sale: /^on_sale\s*=\s*true\b/m.test(block),
        });
      }
    } else if (head === '[[phase]]') {
      const id = strField('id');
      if (!id) continue;
      const released = {};
      const relMatch = /^released\s*=\s*\{([^}]*)\}/m.exec(block);
      if (relMatch) {
        for (const [, k, v] of relMatch[1].matchAll(/([A-Za-z0-9_-]+)\s*=\s*"?(\d{4}-\d{2}-\d{2})"?/g)) {
          released[k] = v;
        }
      }
      const endedMatch = /^ended\s*=\s*"?(\d{4}-\d{2}-\d{2})"?/m.exec(block);
      phases.push({
        id,
        line: strField('line') || 'plan',
        title: strField('title') || id,
        released,
        ended: endedMatch ? endedMatch[1] : null,
        note: strField('note') || '',
        goal: strField('goal') || '',
      });
    }
  }
  if (!lines.length && phases.length) {
    const curMatch = /^current_phase\s*=\s*"([^"]+)"/m.exec(tomlText);
    lines.push({ id: 'plan', title: 'Releases', platforms: [], current_phase: curMatch ? curMatch[1] : null, rolling: false });
  }
  return { roadmapId, lines, channels, phases };
}

function normalizePlatform(p) {
  const low = String(p || '').toLowerCase();
  if (low === 'macos') return 'mac';
  if (low === 'ipados') return 'ios';
  return low;
}

function extractVersionFromTitle(title) {
  const m = /\b(\d+\.\d+(?:\.\d+)?[a-z]?)\b/.exec(String(title || ''));
  return m ? m[1] : String(title || '').trim();
}

export function collectProjectFoundation({ cwd, project, devDir, asOf } = {}) {
  const asOfMs = parseAsOfMs(asOf);
  let targetDir = cwd || '';
  if (!targetDir && project && devDir) {
    const candidate = path.join(devDir, project);
    if (fs.existsSync(candidate)) targetDir = candidate;
  }
  if (!targetDir || !fs.existsSync(targetDir)) {
    return {
      found: false,
      project: project || null,
      key: '',
      card: `Release state: unknown (no local checkout found for ${project || 'project'}; check roadmap.toml or package.json).`,
      lines: [`Release state: unknown (no local checkout found for ${project || 'project'}; check roadmap.toml or package.json).`],
      stale: null,
    };
  }

  const toplevel = runGit(targetDir, ['rev-parse', '--show-toplevel']) || targetDir;
  const commonRaw = runGit(targetDir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    || runGit(targetDir, ['rev-parse', '--git-common-dir']);
  const commonDir = commonRaw ? path.resolve(targetDir, commonRaw) : path.join(toplevel, '.git');
  const repoName = project || path.basename(path.dirname(commonDir));

  // Platform evidence accumulator: platform -> best shipped record + best beta/pending record
  const shipped = new Map(); // platform -> { version, build, date, source, rank }
  const pending = new Map(); // platform -> { version, build, status, date, source }
  const draftOnly = new Map(); // platform -> { version, note, source }
  const unconfirmed = new Map(); // platform -> newer version claimed only by weak evidence
  let newestReleaseMs = 0;
  let newestReleaseDate = null;

  const noteReleaseTime = iso => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    if (asOfMs !== null && ms > asOfMs) return;
    if (ms > newestReleaseMs) {
      newestReleaseMs = ms;
      newestReleaseDate = shortDate(iso);
    }
  };

  const recordShipped = (platRaw, rec) => {
    if (!rec?.version && !rec?.commit) return;
    const plat = normalizePlatform(platRaw);
    const cur = shipped.get(plat);
    if (!cur) {
      shipped.set(plat, { ...rec });
      return;
    }
    const vCmp = rec.version && cur.version ? cmpVer(rec.version, cur.version) : 0;
    // A listing or a plan note is often written before the release it describes, so it
    // cannot raise a version that a log or tag recorded. It can raise a plan entry:
    // plans trail releases (on 2026-12-18 the plan stopped at 1.2 while 1.5 was on sale).
    if (vCmp > 0 && rec.rank < DATED_PLAN_ENTRY && cur.rank >= RECORDED_AT_RELEASE) {
      const prev = unconfirmed.get(plat);
      if (!prev || cmpVer(rec.version, prev.version) > 0) unconfirmed.set(plat, rec);
      return;
    }
    if (vCmp > 0 || (vCmp === 0 && (rec.rank > cur.rank || (!cur.date && rec.date)))) {
      shipped.set(plat, {
        version: rec.version || cur.version,
        build: rec.build || (vCmp === 0 ? cur.build : null),
        commit: rec.commit || (vCmp === 0 ? cur.commit : null),
        date: rec.date || (vCmp === 0 ? cur.date : null),
        source: vCmp === 0 && cur.source && cur.source !== rec.source ? `${rec.source}` : rec.source,
        rank: Math.max(rec.rank, vCmp === 0 ? cur.rank : 0),
      });
    }
  };

  const recordPending = (platRaw, rec) => {
    const plat = normalizePlatform(platRaw);
    const cur = pending.get(plat);
    if (!cur || (rec.version && cur.version && cmpVer(rec.version, cur.version) >= 0)) {
      pending.set(plat, rec);
    }
  };

  const roadmapText = readText(path.join(toplevel, 'roadmap.toml'));
  const roadmap = parseRoadmapStructure(roadmapText);

  // 1. Tracked `.roadmaip/releases.jsonl` and local `.git/release-log.jsonl`
  const channelById = new Map((roadmap?.channels || []).map(c => [c.id, c]));
  const parseJsonlFile = (filePath, label) => {
    const text = readText(filePath);
    if (!text) return;
    for (const raw of text.split('\n')) {
      if (!raw.trim()) continue;
      let row;
      try { row = JSON.parse(raw); } catch { continue; }
      if (row.at && asOfMs !== null && Date.parse(row.at) > asOfMs) continue;
      noteReleaseTime(row.at);
      const chId = row.channel || row.target || '';
      const date = shortDate(row.at);
      const rowLabel = typeof row.label === 'string' ? row.label : '';
      const status = typeof row.status === 'string' ? row.status.toLowerCase() : 'released';

      // Compound App Store label: e.g. "1.5 · iOS (92), Mac (61)"
      if ((chId === 'appstore' || chId === 'appstore-ios') && /ios/i.test(rowLabel) && /mac/i.test(rowLabel)) {
        const vm = /\b(\d+\.\d+(?:\.\d+)?[a-z]?)\b/.exec(rowLabel);
        const ver = row.version || (vm ? vm[1] : null);
        const iosB = /ios\s*\((\d+)\)/i.exec(rowLabel)?.[1] || null;
        const macB = /mac(?:os)?\s*\((\d+)\)/i.exec(rowLabel)?.[1] || null;
        if (ver) {
          recordShipped('ios', { version: ver, build: iosB, date, source: label, rank: 5 });
          recordShipped('mac', { version: ver, build: macB, date, source: label, rank: 5 });
        }
        continue;
      }

      if (chId === 'prod' || chId === 'web') {
        const sha = row.commit ? String(row.commit).slice(0, 7) : null;
        if (status === 'released') {
          shipped.set('web', { version: row.version ? `${row.version} (${sha})` : sha, commit: sha, date, source: label, rank: 5 });
        }
        continue;
      }
      if (chId === 'staging') continue; // staging is pre-production, not shipped

      let platforms = [];
      let isStore = false;
      const chDef = channelById.get(chId);
      if (chDef) {
        platforms = chDef.platforms || [];
        isStore = Boolean(chDef.on_sale) || /^appstore|^store/i.test(chId);
      } else if (/^appstore/i.test(chId)) {
        isStore = true;
        if (/tvos/i.test(chId) || /^tvos\b/i.test(rowLabel) || row.platform === 'tvos') platforms = ['tvos'];
        else if (/mac/i.test(chId) || /^mac/i.test(rowLabel)) platforms = ['mac'];
        else platforms = ['ios'];
      } else if (/^testflight/i.test(chId)) {
        if (/tvos/i.test(chId) || /^tvos\b/i.test(rowLabel) || row.platform === 'tvos') platforms = ['tvos'];
        else if (/mac/i.test(chId) || /^mac/i.test(rowLabel)) platforms = ['mac'];
        else platforms = ['ios'];
      }

      const vm = /^(?:(?:ios|ipados|macos|mac|tvos)\s+)?v?(\d+\.\d+(?:\.\d+)?[a-z]?)\b/i.exec(rowLabel);
      const ver = row.version ? String(row.version) : (vm ? vm[1] : null);
      const bm = /\((\d+)\)/.exec(rowLabel);
      const bld = row.build != null ? String(row.build) : (bm ? bm[1] : null);

      for (const pl of platforms) {
        if (isStore && status === 'released') {
          recordShipped(pl, { version: ver, build: bld, date, source: label, rank: 5 });
        } else if (ver) {
          recordPending(pl, { version: ver, build: bld, status: isStore ? status : 'testflight', date, source: label });
        }
      }
    }
  };

  parseJsonlFile(path.join(toplevel, '.roadmaip', 'releases.jsonl'), '.roadmaip/releases.jsonl');
  // In replay mode (`--as-of`), read only the checkout's own files unless no checkout ledger exists;
  // still honor commonDir spool filtered by `at <= asOf` when `CARTOGRAPHER_IGNORE_SPOOL` is not set.
  if (process.env.CARTOGRAPHER_IGNORE_SPOOL !== '1') {
    parseJsonlFile(path.join(commonDir, 'release-log.jsonl'), '.git/release-log.jsonl');
  }

  // 2. `release/ledger.jsonl` (Spinodal-style build lifecycle ledger)
  const spinLedger = readText(path.join(toplevel, 'release', 'ledger.jsonl'));
  if (spinLedger) {
    for (const raw of spinLedger.split('\n')) {
      if (!raw.trim()) continue;
      let row;
      try { row = JSON.parse(raw); } catch { continue; }
      if (row.flavor === 'internal-studio') continue;
      if (row.at && asOfMs !== null && Date.parse(row.at) > asOfMs) continue;
      noteReleaseTime(row.at);
      const date = shortDate(row.at);
      if (row.event === 'released') {
        recordShipped(row.platform, { version: String(row.version), build: row.build != null ? String(row.build) : null, date, source: 'release/ledger.jsonl', rank: 5 });
      } else if (['submitted', 'approved', 'testing', 'uploaded'].includes(row.event) && row.version) {
        recordPending(row.platform, { version: String(row.version), build: row.build != null ? String(row.build) : null, status: row.event, date, source: 'release/ledger.jsonl' });
      }
    }
  }

  // 3. `roadmap.toml` phases (`released`, `ended`, and explicit phase notes)
  if (roadmap) {
    const lineById = new Map(roadmap.lines.map(l => [l.id, l]));
    for (const phase of roadmap.phases) {
      const ver = extractVersionFromTitle(phase.title);
      const line = lineById.get(phase.line);
      for (const [plat, relDate] of Object.entries(phase.released || {})) {
        if (asOfMs !== null && Date.parse(relDate) > asOfMs) continue;
        noteReleaseTime(relDate);
        recordShipped(plat, { version: ver, date: relDate, source: `roadmap.toml#${phase.id}`, rank: 4 });
      }
      if (phase.ended && (!line?.platforms?.length) && !roadmap.lines.some(l => l.platforms?.length)) {
        if (asOfMs === null || Date.parse(phase.ended) <= asOfMs) {
          noteReleaseTime(phase.ended);
          recordShipped('release', { version: ver, date: phase.ended, source: `roadmap.toml#${phase.id}`, rank: 4 });
        }
      }
      if (phase.note) {
        if (/prepare for submission draft|approval,?\s+and manual release remain open|not yet (?:approved|shipped|released|on sale)/i.test(phase.note)) {
          for (const pl of line?.platforms || []) {
            draftOnly.set(normalizePlatform(pl), { version: ver, source: `roadmap.toml#${phase.id}` });
          }
        }
        if (/\b1\.\d+\s+is\s+(?:shipped|approved|on sale)/i.test(phase.note)) {
          for (const pl of line?.platforms || []) {
            if (/except\s+apple\s*tv/i.test(phase.note) && normalizePlatform(pl) === 'tvos') continue;
            recordShipped(pl, { version: ver, date: null, source: `roadmap.toml#${phase.id}`, rank: 3 });
          }
        }
      }
    }
  }

  // 4. Repository version strings & store listing docs (`app-identity.xcconfig`, `docs/store/LISTING_*.md`, `package.json`, git tags)
  const xcconfig = readText(path.join(toplevel, 'apps', 'capacitor', 'ios', 'app-identity.xcconfig'));
  const xcVer = xcconfig ? (/^MARKETING_VERSION\s*=\s*([\d.]+[a-z]?)/m.exec(xcconfig)?.[1] || null) : null;

  const storeFiles = [
    ['ios', 'docs/store/LISTING_IOS.md'],
    ['mac', 'docs/store/LISTING_MAC.md'],
    ['tvos', 'docs/store/LISTING_TVOS.md'],
  ];
  for (const [plat, rel] of storeFiles) {
    const text = readText(path.join(toplevel, rel));
    if (!text) continue;
    const versions = [
      ...[...text.matchAll(/What['’]s New\s*\(version\s+(\d+\.\d+(?:\.\d+)?[a-z]?)\)/gi)].map(m => m[1]),
      ...[...text.matchAll(/^# .*?\bversion\s+(\d+\.\d+(?:\.\d+)?[a-z]?)\b/gim)].map(m => m[1]),
      ...[...text.matchAll(/Live on the App Store[^:\n]*:\s*(?:iOS|Mac|tvOS)?\s*\*\*(\d+\.\d+(?:\.\d+)?[a-z]?)\*\*/gi)].map(m => m[1]),
    ];
    if (!versions.length) continue;
    versions.sort(cmpVer);
    const highest = versions.at(-1);
    // When both xcconfig MARKETING_VERSION and the platform's store listing record `highest` (or listing <= xcconfig),
    // treat it as corroborated repo evidence rather than letting a missing roadmap `released` field hide it.
    if (!xcVer || cmpVer(highest, xcVer) <= 0) {
      if (draftOnly.get(plat)?.version === highest) continue;
      recordShipped(plat, {
        version: highest,
        date: null,
        source: xcVer === highest ? `${rel} + app-identity.xcconfig` : rel,
        rank: 2,
      });
    }
  }

  // Fallback for single-package / CLI / plugin repos (e.g. session-cartographer, roadmaip): package.json + v* git tags,
  // plus multi-line repos where a v* git tag unambiguously matches one release line's version series (e.g. 0.12.x desktop vs 1.x store).
  const pkgRaw = readText(path.join(toplevel, 'package.json'));
  let pkgVer = null;
  let pkgPrivate = false;
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw);
      pkgPrivate = pkg.private === true;
      if (typeof pkg.version === 'string' && pkg.version !== '0.0.0' && /^\d+\.\d+/.test(pkg.version)) pkgVer = pkg.version;
    } catch {}
  }
  const hasPlatformLines = Boolean(roadmap?.lines?.some(l => l.platforms?.length));
  const tagRows = runGit(toplevel, ['for-each-ref', '--sort=-v:refname', '--format=%(refname:short) %(creatordate:iso-strict)', 'refs/tags/v*']);
  const latestTag = tagRows
    .split('\n')
    .map(row => { const [name, at] = row.split(' '); return { name, at }; })
    .find(t => /^v\d+\.\d+(?:\.\d+)?[a-z]?$/.test(t.name) && (asOfMs === null || Date.parse(t.at) <= asOfMs)) || null;

  if (!hasPlatformLines) {
    // Tags count for repos that release as one unit. They are read even when the plan has
    // ended phases, because the plan can trail the tag.
    if (latestTag) {
      const version = latestTag.name.slice(1);
      noteReleaseTime(latestTag.at);
      recordShipped('release', {
        version,
        date: shortDate(latestTag.at),
        source: `git tag ${latestTag.name}${pkgVer === version ? ' + package.json' : ''}`,
        rank: 5,
      });
    } else if (!shipped.size && pkgVer && !pkgPrivate && roadmap) {
      recordShipped('release', { version: pkgVer, date: null, source: 'package.json', rank: 3 });
    }
  } else if (latestTag && roadmap?.lines?.length) {
    const version = latestTag.name.slice(1);
    const [tagMaj, tagMin] = version.split('.');
    const nonRolling = roadmap.lines.filter(l => !l.rolling && l.platforms?.length);
    const linePhaseVersions = nonRolling.map(l => ({
      line: l,
      versions: roadmap.phases
        .filter(p => p.line === l.id)
        .map(p => extractVersionFromTitle(p.title))
        .filter(v => /^\d+\.\d+/.test(v)),
    })).filter(x => x.versions.length > 0);
    const exactMinorMatches = linePhaseVersions.filter(x => x.versions.some(v => {
      const [maj, min] = v.split('.');
      return maj === tagMaj && min === tagMin;
    }));
    const majorMatches = linePhaseVersions.filter(x => x.versions.some(v => v.split('.')[0] === tagMaj));
    const matched = exactMinorMatches.length === 1 ? exactMinorMatches[0] : (!exactMinorMatches.length && majorMatches.length === 1 ? majorMatches[0] : null);
    if (matched) {
      noteReleaseTime(latestTag.at);
      const src = `git tag ${latestTag.name}${pkgVer === version ? ' + package.json' : ''}`;
      for (const pl of matched.line.platforms) {
        recordShipped(pl, { version, date: shortDate(latestTag.at), source: src, rank: 5 });
      }
    }
  }

  // 5. Release wrapups in `session-milestones.jsonl` (corroborating evidence when present)
  if (devDir) {
    const msPath = path.join(devDir, 'session-milestones.jsonl');
    const msText = readText(msPath, 16 * 1024 * 1024);
    if (msText) {
      for (const line of msText.split('\n')) {
        if (!line.includes(`"project":"${repoName}"`) && !line.includes(`"project": "${repoName}"`)) continue;
        if (!line.includes('session_wrapup')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.project !== repoName || row.milestone !== 'session_wrapup') continue;
        if (row.timestamp && asOfMs !== null && Date.parse(row.timestamp) > asOfMs) continue;
        const desc = String(row.description || '');
        const m = /\b(?:released|shipped|published|tagged)\s+v?(\d+\.\d+(?:\.\d+)?)\b/i.exec(desc);
        if (m && !shipped.size) {
          recordShipped('release', { version: m[1], date: shortDate(row.timestamp), source: `wrapup ${row.event_id}`, rank: 2 });
        }
      }
    }
  }

  // Determine expected platforms & next release per versioned line!
  const expectedPlatforms = [];
  if (roadmap?.lines?.length) {
    for (const l of roadmap.lines) {
      for (const p of l.platforms || []) {
        const norm = normalizePlatform(p);
        if (!expectedPlatforms.includes(norm)) expectedPlatforms.push(norm);
      }
    }
  }
  for (const k of shipped.keys()) if (!expectedPlatforms.includes(k)) expectedPlatforms.push(k);

  // Next release: find the first phase on each versioned line after the highest shipped version on that line!
  const nextReleases = [];
  if (roadmap?.lines?.length) {
    for (const l of roadmap.lines) {
      if (l.rolling) continue;
      const lPhases = roadmap.phases.filter(p => p.line === l.id && /^\d+\.\d+/.test(extractVersionFromTitle(p.title)));
      if (!lPhases.length) {
        // Single-track pre-release plans with named milestone phases (e.g. Research -> Prototype)
        if (l.id === 'plan' && l.current_phase) {
          const curP = roadmap.phases.find(p => p.id === l.current_phase);
          if (curP && !curP.ended && !Object.keys(curP.released || {}).length) {
            nextReleases.push({
              line: l.id,
              lineTitle: l.title,
              version: curP.title,
              phaseId: curP.id,
              source: `roadmap.toml#${curP.id}`,
              basis: 'roadmap.toml',
            });
          }
        }
        continue;
      }
      const lPlats = (l.platforms || []).map(normalizePlatform);
      let highestShipped = null;
      for (const pl of (lPlats.length ? lPlats : ['release'])) {
        const s = shipped.get(pl);
        if (s?.version && /^\d+\.\d+/.test(s.version) && (!highestShipped || cmpVer(s.version, highestShipped) > 0)) {
          highestShipped = s.version;
        }
      }
      let nextPhase = null;
      if (highestShipped) {
        const idx = lPhases.findIndex(p => extractVersionFromTitle(p.title) === highestShipped);
        if (idx >= 0 && idx + 1 < lPhases.length) nextPhase = lPhases[idx + 1];
        else nextPhase = lPhases.find(p => cmpVer(extractVersionFromTitle(p.title), highestShipped) > 0) || null;
        if (!nextPhase && l.current_phase) {
          const curP = roadmap.phases.find(p => p.id === l.current_phase);
          if (curP && !curP.ended && !Object.keys(curP.released || {}).length && !/^\d+\.\d+/.test(extractVersionFromTitle(curP.title))) {
            nextPhase = curP;
          }
        }
      } else if (l.current_phase) {
        nextPhase = roadmap.phases.find(p => p.id === l.current_phase) || null;
      }
      // The newest build in testing above what has shipped is stronger evidence than the
      // plan. When the plan names an older version, show both rather than pick silently.
      let testing = null;
      for (const pl of lPlats) {
        const p = pending.get(pl);
        if (!p?.version || (highestShipped && cmpVer(p.version, highestShipped) <= 0)) continue;
        if (!testing || cmpVer(p.version, testing.version) > 0) testing = p;
      }
      const planVersion = nextPhase ? extractVersionFromTitle(nextPhase.title) : null;
      const planSource = nextPhase ? `roadmap.toml#${nextPhase.id}` : null;
      const planIsBehind = testing && (!planVersion
        || (/^\d+\.\d+/.test(planVersion) && cmpVer(testing.version, planVersion) > 0));
      if (planIsBehind) {
        nextReleases.push({
          line: l.id,
          lineTitle: l.title,
          version: testing.version,
          phaseId: null,
          source: `${testing.status}, ${testing.source}${testing.date ? ` ${testing.date}` : ''}`
            + (planVersion ? `; the plan says ${planVersion}, ${planSource}` : ''),
          basis: testing.status + (planVersion ? `; the plan says ${planVersion}` : ''),
        });
      } else if (nextPhase) {
        nextReleases.push({ line: l.id, lineTitle: l.title, version: planVersion, phaseId: nextPhase.id, source: planSource, basis: 'roadmap.toml' });
      }
    }
  }

  // 6. Checkout / worktree staleness against `origin/<default>` and newest release record
  let defaultBranch = '';
  const originHead = runGit(targetDir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead.startsWith('origin/')) defaultBranch = originHead.slice('origin/'.length);
  if (!defaultBranch) {
    for (const cand of ['main', 'master', 'electron']) {
      if (runGit(targetDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${cand}`])) {
        defaultBranch = cand;
        break;
      }
    }
  }
  let behindRemote = 0;
  if (defaultBranch) {
    const cnt = Number(runGit(targetDir, ['rev-list', '--count', `HEAD..refs/remotes/origin/${defaultBranch}`]));
    if (Number.isFinite(cnt) && cnt > 0) {
      behindRemote = cnt;
      const remoteLedger = runGit(targetDir, ['show', `refs/remotes/origin/${defaultBranch}:.roadmaip/releases.jsonl`]);
      if (remoteLedger) {
        for (const raw of remoteLedger.split('\n')) {
          if (!raw.trim()) continue;
          try { noteReleaseTime(JSON.parse(raw).at); } catch {}
        }
      }
    }
  }
  const headCommitIso = runGit(targetDir, ['log', '-1', '--format=%cI', 'HEAD']);
  const headCommitMs = headCommitIso ? Date.parse(headCommitIso) : null;
  // Predates release by > 60s (avoids flagging a release commit recorded a second after commit timestamp)
  const predatesRelease = Boolean(
    headCommitMs && newestReleaseMs && (newestReleaseMs - headCommitMs > 60 * 1000) && asOfMs === null,
  );

  const staleParts = [];
  if (behindRemote > 0) staleParts.push(`HEAD is ${behindRemote} commit${behindRemote === 1 ? '' : 's'} behind origin/${defaultBranch}`);
  if (predatesRelease && newestReleaseDate) staleParts.push(`checkout commit (${shortDate(headCommitIso)}) predates latest release record (${newestReleaseDate})`);
  const stale = staleParts.length ? `Stale checkout: ${staleParts.join('; ')}.` : null;

  const hasEvidence = shipped.size > 0 || pending.size > 0 || draftOnly.size > 0 || nextReleases.length > 0;
  if (!hasEvidence) {
    return {
      found: false,
      project: repoName,
      key: '',
      card: 'Releases: unknown (no release ledger, tags or roadmap phases found — check package.json, roadmap.toml or git tags).',
      lines: [
        'Releases: unknown (no release ledger, tags or roadmap phases found — check package.json, roadmap.toml or git tags).',
        ...(stale ? [stale] : []),
      ],
      stale,
      behindRemote,
      predatesRelease,
    };
  }

  // Format concise, evidence-attributed platform summary
  const platParts = [];
  const platBrief = []; // the same values without paths and builds, for the start note
  if (!expectedPlatforms.length && nextReleases.length) {
    platParts.push('none yet (no tags or ended phases in roadmap.toml)');
    platBrief.push('none yet');
  }
  for (const pl of expectedPlatforms) {
    const s = shipped.get(pl);
    const p = pending.get(pl);
    const dr = draftOnly.get(pl);
    if (s) {
      const bld = s.build ? ` (${s.build})` : '';
      const dt = s.date ? `, ${s.date}` : '';
      const nextPend = p && p.version && s.version && cmpVer(p.version, s.version) > 0
        ? `; ${p.status} ${p.version}${p.build ? ` (${p.build})` : ''}`
        : '';
      const u = unconfirmed.get(pl);
      const claim = u && cmpVer(u.version, s.version) > 0
        ? `; ${/LISTING/.test(u.source) ? 'listing' : u.source} says ${u.version}, no release record`
        : '';
      platParts.push(`${pl} ${s.version}${bld} [${s.source}${dt}${claim}${nextPend}]`);
      const facts = [s.date, claim.slice(2), nextPend ? `${p.status} ${p.version}` : ''].filter(Boolean);
      platBrief.push(`${pl} ${s.version}${facts.length ? ` (${facts.join('; ')})` : ''}`);
    } else if (dr) {
      platParts.push(`${pl} not yet shipped (${dr.version} draft in ${dr.source})`);
      platBrief.push(`${pl} not yet shipped (${dr.version} draft)`);
    } else if (p) {
      platParts.push(`${pl} not yet shipped (${p.status} ${p.version}${p.build ? ` (${p.build})` : ''} in ${p.source})`);
      platBrief.push(`${pl} not yet shipped (${p.status} ${p.version})`);
    } else {
      platParts.push(`${pl} unknown (check .roadmaip/releases.jsonl or roadmap.toml)`);
      platBrief.push(`${pl} unknown`);
    }
  }

  const nextPart = nextReleases.length
    ? nextReleases.map(n => (nextReleases.length > 1 ? `${n.line} ${n.version} [${n.source}]` : `${n.version} [${n.source}]`)).join(', ')
    : 'unknown (check roadmap.toml current_phase)';

  const nextBrief = nextReleases.length
    ? nextReleases.map(n => `${nextReleases.length > 1 ? `${n.line} ` : ''}${n.version} (${n.basis})`).join(', ')
    : nextPart;

  const card = `Releases: ${platParts.join('; ')} · Next: ${nextPart}.`;
  const key = crypto.createHash('sha1').update(card).digest('hex').slice(0, 12);

  return {
    found: true,
    project: repoName,
    key,
    card,
    // Two parts, so the start note can shorten the platform list and keep Next whole.
    brief: { releases: `Releases: ${platBrief.join('; ')}`, next: `Next: ${nextBrief}.` },
    lines: [card, ...(stale ? [stale] : [])],
    stale,
    behindRemote,
    predatesRelease,
    shipped: Object.fromEntries(shipped),
    nextReleases,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  let cwd = '', project = '', devDir = process.env.CARTOGRAPHER_DEV_DIR || path.join(process.env.HOME || '', 'Documents', 'dev'), asOf = '', json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') json = true;
    else if (a === '--cwd') cwd = args[++i] || '';
    else if (a === '--project') project = args[++i] || '';
    else if (a === '--dev-dir') devDir = args[++i] || '';
    else if (a === '--as-of') asOf = args[++i] || '';
  }
  const res = collectProjectFoundation({ cwd, project, devDir, asOf });
  if (json) process.stdout.write(`${JSON.stringify(res)}\n`);
  else process.stdout.write(`${res.lines.join('\n')}\n`);
}
