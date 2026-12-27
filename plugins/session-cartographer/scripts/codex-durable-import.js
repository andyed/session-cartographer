#!/usr/bin/env node
// Explicit import only. A partial collection must not displace the last
// successful snapshot. The native connector has no access to the raw ledger.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { collectDurableHistory } from './codex-durable-collector.js';
import { projectDurableHistory, validateDurableProjection } from './codex-durable-history.js';
import { bindingPaths } from './codex-bindings.js';
import { parseJsonl } from './recall-join.js';

// Node hosts pass the connector callbacks directly. A connector isolated
// from the filesystem can send the compact projection over stdin instead.
export async function refreshDurableHistory({ searchLog, dryRun = false, observationsOnly = false, ...callbacks }) {
  const snapshot = await collectDurableHistory(callbacks);
  if (!snapshot.complete && !observationsOnly) return { saved: false, coverage: snapshot.coverage, errors: snapshot.errors };
  return { ...importDurableHistory(snapshot, { searchLog, dryRun, observationsOnly: observationsOnly && !snapshot.complete }), coverage: snapshot.coverage };
}

export function importDurableHistory(data, { searchLog, projected = false, dryRun = false, observationsOnly = false } = {}) {
  searchLog ||= process.env.CARTOGRAPHER_SEARCH_CALL_LOG
    || path.join(process.env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev'), '.carto', 'search-calls.jsonl');
  const target = bindingPaths(searchLog)[observationsOnly ? 2 : 0];
  const snapshot = validateDurableProjection(projected ? data : projectDurableHistory(data, parseJsonl(searchLog).rows, { observationsOnly }), { observationsOnly });
  if (!dryRun) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const tmp = target + '.' + randomUUID();
    try {
      fs.writeFileSync(tmp, JSON.stringify(snapshot), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, target);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  const n = fn => snapshot.records.filter(fn).length;
  return { saved: !dryRun, complete: snapshot.complete, missing_item_pages: snapshot.missing_item_pages, as_of: snapshot.as_of, threads: snapshot.threads, skipped: snapshot.skipped,
    operations: snapshot.records.length, original_results: n(r => r.minted),
    query_candidates: n(r => r.candidate), followups: n(r => r.requested) };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: node scripts/codex-durable-import.js [--projected] [--dry-run] [--observations-only] < snapshot.json\n'
      + 'Read a complete collector snapshot from stdin. --projected accepts only the compact ID projection. --observations-only stores item-page gaps separately without attribution.');
  } else {
    try {
      if (args.some(x => !['--projected', '--dry-run', '--observations-only'].includes(x))) throw new Error();
      const data = JSON.parse(fs.readFileSync(0, 'utf8'));
      console.log(JSON.stringify(importDurableHistory(data, { observationsOnly: args.includes('--observations-only'), projected: args.includes('--projected'), dryRun: args.includes('--dry-run') })));
    } catch {
      console.error('Durable import failed. Check the complete host export, arguments and destination. Previous snapshot retained.');
      process.exitCode = 1;
    }
  }
}
