// A roadmap plan-item hit (event id `plan-…`, written by roadmap-source.js)
// records the plan file as its transcript_path and a file://…#Lstart-Lend
// deeplink. Plans run past 1 MB, so a hit that offers the file as a transcript
// invites a whole-file read. These helpers turn such a hit into the bounded
// read instead: `roadmaip item <plan>/<item> --roadmap <file>` plus the range.
//
// Everything is derived from fields every plan hit already carries (summary,
// transcript_path, deeplink), so rows indexed before this existed route the
// same way without a reindex. The portable CLI path in cartographer-search.sh
// mirrors this logic in awk; tests cover both.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLAN_ID = /^plan-/;
// roadmap-source.js summary head: `[roadmap:<state>] <planId>/<itemId>…`.
// Unanchored: the portable keyword path returns the record body as summary.
const SUMMARY_HEAD = /\[roadmap:[^\]]*\]\s+([^\s/]+)\/([^\s:(]+)/;
const LINE_RANGE = /#L(\d+)-L(\d+)$/;

export function isPlanItemHit(hit) {
  return Boolean(hit && typeof hit.event_id === 'string' && PLAN_ID.test(hit.event_id));
}

function tildify(p) {
  const home = os.homedir();
  return home && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p;
}

function fileFromDeeplink(deeplink) {
  if (typeof deeplink !== 'string' || !deeplink.startsWith('file://')) return null;
  try {
    return decodeURIComponent(new URL(deeplink).pathname);
  } catch {
    return null;
  }
}

/**
 * The roadmaip CLI as a shell command prefix. ROADMAIP_CLI overrides; else the
 * checkout under the corpus root, else a `roadmaip` on PATH (its npm bin).
 */
export function roadmaipCommand({ env = process.env, devDir } = {}) {
  if (env.ROADMAIP_CLI) return env.ROADMAIP_CLI;
  const root = devDir || env.CARTOGRAPHER_DEV_DIR || path.join(os.homedir(), 'Documents', 'dev');
  const cli = path.join(root, 'roadmaip', 'src', 'cli.mjs');
  return fs.existsSync(cli) ? `node ${tildify(cli)}` : 'roadmaip';
}

/**
 * The bounded read for a plan-item hit, or null when the hit is not one or
 * lacks what the command needs. Accepts a recall hit or a full stored record
 * (which also carries roadmap_id / roadmap_item / roadmap_locale).
 */
export function planItemRead(hit, opts = {}) {
  if (!isPlanItemHit(hit)) return null;
  const head = SUMMARY_HEAD.exec(String(hit.summary || ''));
  const planId = hit.roadmap_id || head?.[1];
  const itemId = hit.roadmap_item || head?.[2];
  const locale = hit.roadmap_locale || {};
  const file = locale.file || hit.transcript_path || fileFromDeeplink(hit.deeplink);
  if (!planId || !itemId || !file) return null;
  let start = Number(locale.start_line) || null;
  let end = Number(locale.end_line) || null;
  if (!start || !end) {
    const m = LINE_RANGE.exec(String(locale.deeplink || hit.deeplink || ''));
    if (m) { start = Number(m[1]); end = Number(m[2]); }
  }
  const command = `${roadmaipCommand(opts)} item ${planId}/${itemId} --roadmap ${tildify(file)}`;
  const range = start && end ? `lines ${start}-${end} of ${path.basename(file)}` : null;
  return { command, plan: planId, item: itemId, file, start_line: start, end_line: end, range };
}

/** The one line a hit prints in place of its transcript and deeplink. */
export function planItemReadLine(read) {
  return `read: ${read.command}${read.range ? `  (${read.range}; never open the plan file whole)` : '  (never open the plan file whole)'}`;
}
