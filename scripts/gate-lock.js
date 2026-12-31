// Shared with Explorer. Only the producer can retire or replace a gate lock.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  try { process.kill(n, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function processInfo(pid) {
  if (process.platform === 'win32') return null;
  try {
    const line = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=,lstart='], {
      encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    const [, parent, date] = /^(\d+)\s+(.+)$/.exec(line) || [];
    if (Number.isFinite(Date.parse(date))) return { parent: Number(parent), started: Date.parse(date) };
  } catch { /* restricted process table */ }
  return null;
}

export function readGateLock(receipts, inspect = processInfo) {
  const file = path.join(receipts, '.active-gate');
  let text;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024) return { state: 'invalid' };
    text = fs.readFileSync(file, 'utf8');
  } catch (e) { return ['ENOENT', 'ENOTDIR'].includes(e.code) ? null : { state: 'unreadable' }; }
  const [raw, commit, since, group, extra] = text.trim().split(/\s+/);
  const pid = Number(raw);
  const started = Date.parse(since);
  if (!/^[1-9]\d{0,9}$/.test(raw) || pid > 2147483647 || !/^[a-f0-9]{4,64}$/.test(commit || '')
    || !Number.isFinite(started) || !/^\d{4}-\d\d-\d\dT/.test(since) || started > Date.now() + 1000
    || extra || (group && !/^[\w.-]+$/.test(group))) return { state: 'invalid' };
  const lock = { pid, commit, started_at: new Date(started).toISOString(), group: group || null };
  if (!pidAlive(pid)) return { ...lock, state: 'stale' };
  const info = inspect(pid);
  // The shell starts before it takes the lock. A later birth means PID reuse.
  if (info && info.started > started + 1000) return { ...lock, state: 'stale' };
  return { ...lock, state: 'running', parent: info?.parent ?? null, start_verified: !!info };
}

export function activeGateGroup(receipts, commit) {
  const lock = readGateLock(receipts);
  if (lock?.state !== 'running' || !commit || !lock.group?.startsWith(`mav-${lock.commit}-`)) return null;
  return commit.startsWith(lock.commit) || lock.commit.startsWith(commit) ? lock.group : null;
}

// Only a matching, running train job can identify the automation. Rider
// sessions submitted branches, and the conductor field is a scripts hash.
function trainJob(git, lock) {
  const dir = path.join(git, 'release-train', 'full-gate');
  try {
    const matches = fs.readdirSync(dir).filter(f => f.startsWith(lock.commit) && /^[a-f0-9]{40,64}\.json$/.test(f));
    if (matches.length !== 1) return null;
    const file = path.join(dir, matches[0]);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    const job = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (job.state === 'running' && matches[0] === job.commit + '.json' && pidAlive(job.pid)
      && (!lock.parent || job.pid === lock.parent)) return job.commit;
  } catch { /* independent gate, or job changed during discovery */ }
  return null;
}

export function localGates(dev, project, now) {
  // Include quiet projects too. A gate can outlive every session in the roster.
  const names = project ? [project] : fs.readdirSync(dev, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name);
  const gates = [];
  for (const name of names.sort()) {
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') continue;
    const git = path.join(dev, name, '.git');
    const lock = readGateLock(path.join(git, 'gate-receipts'));
    if (!lock) continue;
    const full = lock.state === 'running' && trainJob(git, lock);
    gates.push({ project: name, ...lock, commit: full || lock.commit || null,
      automation: full ? 'release train' : null,
      elapsed_ms: lock.state === 'running' ? Math.max(0, now - Date.parse(lock.started_at)) : null });
  }
  return gates;
}
