// Private, advisory state. A separate file per holder AND target lets two
// sessions disagree without either erasing the other. Standup only reads.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { safeSessionId } from './mailbox-store.js';
import { isResolved } from './sentinels.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const filename = row => hash(row.session_id) + '-' + hash(JSON.stringify([row.project, row.kind, row.target])) + '.json';
const directory = dev => path.join(dev, '.carto', 'claims');
const validName = /^[a-f0-9]{64}-[a-f0-9]{64}\.json$/;
const text = v => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\x00-\x1f\x7f]/.test(v);

export function validTarget({ project, kind, target }) {
  if (!text(project) || !isResolved(project) || !/^[\w.-]+$/.test(project) || /^\.{1,2}$/.test(project) || !text(target)) return false;
  if (kind === 'item') return target.startsWith(project + '/') && /^[\w.-]+\/[\w-][\w.-]*$/.test(target);
  return kind === 'path' && !target.includes('\\') && !path.isAbsolute(target)
    && target.split('/').every(p => p && p !== '..' && p !== '.' && p !== '.git');
}

function files(dev) {
  try { return fs.readdirSync(directory(dev)).filter(f => validName.test(f)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

export function liveClaims(dev, project, now = Date.now()) {
  const rows = [];
  for (const name of files(dev)) {
    try {
      const file = path.join(directory(dev), name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 8192) continue;
      const c = JSON.parse(fs.readFileSync(file, 'utf8'));
      if ((project && project !== c.project) || !validTarget(c) || !text(c.session_id)
        || safeSessionId(c.session_id) !== c.session_id || !text(c.provider) || name !== filename(c)) continue;
      const start = Date.parse(c.since), end = Date.parse(c.expires);
      if (!(start <= now && now < end)) continue;
      rows.push({ project: c.project, kind: c.kind, target: c.target, session_id: c.session_id, provider: c.provider,
        since: new Date(start).toISOString(), expires: new Date(end).toISOString(), remaining_ms: end - now });
    } catch { /* concurrent release or malformed claim */ }
  }
  return rows.sort((a, b) => a.since.localeCompare(b.since));
}

export function overlaps(a, b) {
  return a.project === b.project && a.kind === b.kind && (a.target === b.target ||
    (a.kind === 'path' && (a.target.startsWith(b.target + '/') || b.target.startsWith(a.target + '/'))));
}

export function saveClaim(dev, row) {
  if (!validTarget(row) || !text(row.provider) || !safeSessionId(row.session_id)) throw Error('Invalid claim');
  const dir = directory(dev);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, '.' + randomUUID());
  fs.writeFileSync(temp, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temp, path.join(dir, filename(row))); }
  finally { fs.rmSync(temp, { force: true }); }
}

export function releaseClaims(dev, session, target = null) {
  if (!safeSessionId(session)) throw Error('A session ID is required');
  const names = target ? [filename({ ...target, session_id: session })]
    : files(dev).filter(f => f.startsWith(hash(session) + '-'));
  let released = 0;
  for (const name of names) {
    try { fs.unlinkSync(path.join(directory(dev), name)); released++; }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return released;
}
