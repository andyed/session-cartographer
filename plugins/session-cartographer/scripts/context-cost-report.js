#!/usr/bin/env node
// Explicit offline scan. Never import this from a hook.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { listCodexRollouts, listAntigravityTranscripts } from './codex-call-evidence.js';
import { transcriptStream } from './transcript-file.js';
import { claudeRoot, usageSample } from './context-cost.js';
import { isResolved } from './sentinels.js';

function* claudeFiles(dir, since, issues, depth = 0) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { if (depth || e.code !== 'ENOENT') issues.unreadable++; return; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && depth < 3) {
      if (depth < 2 || entry.name === 'subagents') yield* claudeFiles(file, since, issues, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl') && (depth === 1 || depth === 3)) {
      try {
        if (fs.statSync(file).mtimeMs >= since) yield { file, session_id: entry.name.slice(0, -6), worker: depth === 3 };
      } catch { issues.unreadable++; }
    }
  }
}

const counters = () => ({ requests: 0, fresh: 0, writes: 0, cached: 0, output: 0,
  largeReturns: 0, returnFresh: 0, afterSleep: 0, afterHandback: 0 });

async function scan(file, provider, session, issues, since, now) {
  // Claude may record several blocks per response. Keep only small counters,
  // never prompts, tool arguments or transcripts in the report.
  const samples = new Map();
  let hasCounter = false;
  for await (const line of readline.createInterface({ input: transcriptStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { issues.malformed++; continue; }
    if (provider === 'codex' && row?.payload?.type === 'token_count' && row.payload.info) {
      // An aborted child can inherit its parent's counters before it makes any request.
      const time = Date.parse(row.timestamp);
      if (time >= since && time < now) hasCounter = true;
    }
    const sample = usageSample(row, provider);
    if (!sample || !isResolved(sample.id)) continue;
    const prior = samples.get(sample.id);
    if (provider === 'claude') {
      if (row.sessionId && !row.isSidechain && row.sessionId !== session) continue;
      for (const block of Array.isArray(row.message.content) ? row.message.content : []) {
        if (block?.type !== 'tool_use') continue;
        if (block.name === 'Bash' && /\bsleep\b/.test(block.input?.command)) sample.sleep = true;
        if (block.name === 'SubagentHandback') sample.handback = true;
      }
    }
    if (provider === 'codex' && row.payload.thread_id && row.payload.thread_id !== session) continue;
    if (prior) {
      sample.time = prior.time;
      sample.sleep ||= prior.sleep;
      sample.handback ||= prior.handback;
    }
    samples.set(sample.id, sample);
  }
  if (!samples.size && hasCounter) issues.codexCounterOnly++;
  return [...samples.values()].sort((a, b) => a.time - b.time);
}

export async function contextReport({ env = process.env, home, hours = 24, now = Date.now() } = {}) {
  const since = now - hours * 3600000;
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isFinite(new Date(since).getTime())) throw Error('Expected positive hours');
  const issues = { unreadable: 0, malformed: 0, codexCounterOnly: 0 };
  const sources = { claude: claudeFiles(claudeRoot(env, home), since, issues),
    codex: listCodexRollouts({ env, home, since }), antigravity: listAntigravityTranscripts({ env, home, since }) };
  const totals = {}, sessions = [];
  for (const [provider, files] of Object.entries(sources)) {
    const seen = new Set();
    for (const { file, session_id: session, worker } of files) {
      if (!isResolved(session)) continue;
      const group = worker ? 'claude-worker' : provider;
      const values = counters();
      let samples;
      try { samples = await scan(file, provider, session, issues, since, now); }
      catch { issues.unreadable++; continue; }
      let previous;
      for (const sample of samples) {
        if (sample.time < since) { previous = sample; continue; }
        if (sample.time >= now) break;
        const key = provider === 'antigravity' ? session + '/' + sample.id : sample.id;
        if (seen.has(key)) { previous = sample; continue; }
        seen.add(key);
        values.requests++;
        for (const field of ['fresh', 'writes', 'cached', 'output']) values[field] += sample[field];
        // Retain the audit's retrospective screen. This doesn't prove cache expiry.
        if (sample.fresh >= 100000 && previous && sample.time - previous.time > 300000) {
          values.largeReturns++;
          values.returnFresh += sample.fresh;
          if (previous.sleep) values.afterSleep += sample.fresh;
          if (previous.handback) values.afterHandback += sample.fresh;
        }
        previous = sample;
      }
      if (!values.requests) continue;
      totals[group] ??= counters();
      for (const field of Object.keys(values)) totals[group][field] += values[field];
      sessions.push({ group, session, ...values });
    }
  }
  sessions.sort((a, b) => b.returnFresh - a.returnFresh || b.fresh - a.fresh);
  return { since: new Date(since).toISOString(), until: new Date(now).toISOString(), totals, issues, sessions };
}

function print(report) {
  console.log('Local token usage  ' + report.since + ' – ' + report.until);
  console.table(report.totals);
  const top = report.sessions.filter(s => s.largeReturns).slice(0, 8);
  if (top.length) console.table(top.map(({ group, session, largeReturns, returnFresh, afterSleep, afterHandback }) =>
    ({ group, session, largeReturns, returnFresh, afterSleep, afterHandback })));
  console.log('Fresh includes writes. Returns are ≥100K fresh after >5 min. Sleep and handback are preceding Claude tool signals, not proven savings.');
  if (!report.sessions.length) console.log('No usage samples found in the selected window.');
  if (Object.values(report.issues).some(Boolean)) console.warn('Read issues or excluded counter-only files', report.issues);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { hours: { type: 'string', default: '24' }, json: { type: 'boolean' } } });
  const report = await contextReport({ hours: Number(values.hours) });
  if (values.json) console.log(JSON.stringify(report));
  else print(report);
}
