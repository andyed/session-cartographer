// Private, disposable acceleration for transcript scans. A cached scan says
// nothing about uniqueness until every other candidate has also been read.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

export function evidenceCachePath(env = process.env) {
  const dev = env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
  return path.join(dev, '.carto', 'call-evidence.json');
}

const version = 1;
const key = (file) => createHash('sha256').update(file).digest('hex');
const identity = (f) => [f.ino, f.size, f.mtimeMs, f.ctimeMs].join(':')
  + (f.derivation === 'cursor_agent_store' ? ':cursor-v2' : '');

// Codex and Grok are self-contained. AGY can spill results into separately
// changing step files, so its historical scans cannot be reused by mtime.
export function readEvidenceCache(files, target = evidenceCachePath()) {
  const hits = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (saved.version !== version) return hits;
    for (const f of files) {
      if (!['codex_rollout', 'cursor_agent_store'].includes(f.derivation)) continue;
      const item = saved.scans[key(f.file)];
      if (item?.identity !== identity(f) || item.session_id !== f.session_id) continue;
      if (!Array.isArray(item.minted) || !item.minted.every(id => typeof id === 'string')
        || !Array.isArray(item.named) || !item.named.every(pair => Array.isArray(pair)
          && pair.length === 3 && pair.every(id => typeof id === 'string'))) continue;
      if (f.derivation === 'cursor_agent_store' && (!Array.isArray(item.origins)
        || item.origins.length !== item.minted.length || item.origins.some((o, i) => o?.callId !== item.minted[i]))) continue;
      hits.set(f.file, { file: f.file, session_id: f.session_id, derivation: f.derivation,
        readable: true, reason: null, origins: item.origins, minted: item.minted, named: item.named, foreign_rows: item.foreign_rows });
    }
  } catch { hits.clear(); } // a missing or damaged cache costs one cold scan
  return hits;
}

// Explicit CLI backfill only. Save IDs, never transcript text, arguments or
// full paths. The compact call list is a dated report, never used as input.
export function saveEvidenceCache(files, scans, calls, target = evidenceCachePath()) {
  const byPath = new Map(scans.map(s => [s.file, s]));
  const records = {};
  for (const f of files) {
    const s = byPath.get(f.file);
    if (!s?.readable || !['codex_rollout', 'cursor_agent_store'].includes(f.derivation)) continue;
    records[key(f.file)] = { identity: identity(f), session_id: f.session_id,
      minted: s.minted, origins: s.origins, named: s.named, foreign_rows: s.foreign_rows };
  }
  const derived = [];
  for (const c of calls.values()) {
    if (c.derived_session_id) derived.push({ call_id: c.call_id, derived_session_id: c.derived_session_id, derived_provider: c.derived_provider, replay_copies: c.replay_copies,
      session_derivation: c.session_derivation, derived_used: c.derived_used, derived_fetched: c.derived_fetched });
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = target + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version, as_of: new Date().toISOString(), scans: records, derived }),
      { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, target);
  } finally { fs.rmSync(tmp, { force: true }); }
  return { cached_files: Object.keys(records).length, derived_calls: derived.length };
}
