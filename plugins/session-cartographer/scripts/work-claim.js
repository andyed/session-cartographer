#!/usr/bin/env node
// Run from the checkout being claimed for a path. Item IDs carry their own project.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { senderFromEnv, devDir, safeSessionId } from './mailbox.js';
import { liveClaims, overlaps, releaseClaims, saveClaim, validTarget } from './work-claims.js';

function targetFor(flag, value) {
  if (flag === '--item') return { project: value.split('/')[0], kind: 'item', target: value };
  if (flag !== '--path') throw Error('Expected --item project/id or --path path');
  const [root, common] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
    { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd().split(/\r?\n/);
  const rel = path.relative(root, path.resolve(value));
  return { project: path.basename(path.dirname(common)), kind: 'path', target: rel.split(path.sep).join('/') };
}

function main([action, flag, value, ttlFlag, ttl, ...extra]) {
  if (action === '--help') {
    console.log('work-claim.js claim (--item project/id | --path path) --ttl 30m\nwork-claim.js release (--item project/id | --path path | --all)');
    return;
  }
  const dev = devDir();
  const { id, provider } = senderFromEnv(process.env, { shell: true });
  if (!safeSessionId(id)) throw Error('No resolved session ID in the environment. Cannot change claims.');
  if (action === 'release' && flag === '--all' && !value) {
    console.log(`Released ${releaseClaims(dev, id)} claims for ${id}.`);
    return;
  }
  if (!['claim', 'release'].includes(action) || !value || extra.length || (action === 'release' && ttlFlag !== undefined))
    throw Error('Usage: work-claim.js claim|release --item project/id|--path path [--ttl 20m]');
  const target = targetFor(flag, value);
  if (!validTarget(target)) throw Error('Use project/item-id or a path inside the current Git checkout.');
  if (action === 'release') {
    console.log(releaseClaims(dev, id, target) ? 'Released your claim.' : 'No matching claim for this session.');
    return;
  }
  const match = /^([1-9]\d*)([smh])$/.exec(ttl || '');
  if (ttlFlag !== '--ttl' || !match) throw Error('Give a positive --ttl such as 30m or 2h.');
  const duration = Number(match[1]) * { s: 1000, m: 60000, h: 3600000 }[match[2]];
  const now = Date.now();
  const expires = new Date(now + duration).toISOString();
  for (const c of liveClaims(dev, target.project, now)) {
    if (c.session_id !== id && overlaps(c, target))
      console.warn(`Already claimed: ${c.target} · ${c.provider} ${c.session_id} until ${c.expires}. Coordinate before editing.`);
  }
  saveClaim(dev, { ...target, session_id: id, provider, since: new Date(now).toISOString(), expires });
  console.log(`Advisory claim · ${target.project} · ${target.target} · ${id} until ${expires}`);
}

try { main(process.argv.slice(2)); }
catch (e) { console.error('work-claim: ' + e.message); process.exitCode = 2; }
