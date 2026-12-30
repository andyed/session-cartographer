#!/usr/bin/env node
/**
 * turn-ledger.js: which turns of a session still have to be sent to the index.
 *
 * retro-index.sh checkpoints a session by transcript mtime, so one added turn
 * makes the whole session due again. This is the finer record: one
 * `<event_id>\t<hash of the payload>` row per turn the indexer accepted, one
 * file per session. retro-index.sh appends a row after each accepted turn, so
 * a killed or failed run leaves its unsent turns without one.
 *
 * Usage: turn-ledger.js plan <turns.jsonl> <ledger.tsv>
 *   turns.jsonl  every turn of the session, in order, one payload per line
 *   stdout       `<event_id>\t<hash>\t<payload>` for each turn to send, then
 *                `#end\t<turns in the session>`. A plan without that last row
 *                was cut short and must not be read as "nothing to send".
 *
 * Sent: a turn with no row, and the last recorded turn when it has grown.
 * A recorded turn that is gone, or an earlier one that changed, means the
 * transcript shrank or was rewritten, and then every turn is sent.
 *
 * Rows for turns about to be sent are dropped from the ledger before any is
 * sent. A resend that dies partway is then finished by the next run.
 */
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROW = /^([^\t]+)\t([0-9a-f]{32})$/;

/** Recorded hash per event id. A torn row does not parse, so its turn is resent. */
export function readLedger(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const rows = new Map();
  for (const line of text.split('\n')) {
    const match = ROW.exec(line);
    if (match) rows.set(match[1], match[2]);
  }
  return rows;
}

/**
 * The recorded rows that still hold.
 * @param {Array<{id: string, hash: string}>} turns every turn, in order
 * @param {Map<string, string>} recorded
 */
export function heldRows(turns, recorded) {
  // A repeated id is one point in the index, and the last payload wins there.
  const current = new Map(turns.map(({ id, hash }) => [id, hash]));
  for (const id of recorded.keys()) if (!current.has(id)) return new Map();
  const known = [...current].filter(([id]) => recorded.has(id));
  const changed = known.filter(([id, hash]) => recorded.get(id) !== hash);
  if (!changed.length) return new Map(known);
  const last = known.at(-1)[0];
  if (changed.length > 1 || changed[0][0] !== last) return new Map();
  return new Map(known.slice(0, -1));
}

// Bytes, not strings: a grouper may cut a body inside a character, and readline
// also breaks lines at U+2028, which a payload can hold unescaped.
async function* payloads(file) {
  let parts = [];
  for await (const chunk of createReadStream(file)) {
    let start = 0;
    for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
      const line = Buffer.concat([...parts, chunk.subarray(start, end)]);
      parts = [];
      if (line.length) yield line;
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  }
  if (parts.length) yield Buffer.concat(parts);
}

// A payload without a readable id is always sent and never recorded, so the
// indexer gets to refuse it and the session stays due.
function identify(line) {
  let id;
  try {
    id = JSON.parse(line.toString('utf8')).event_id;
  } catch { /* the indexer reports it */ }
  if (typeof id !== 'string' || !/^[^\s#?][^\t\r\n]*$/.test(id)) id = '?';
  return { id, hash: createHash('sha256').update(line).digest('hex').slice(0, 32) };
}

async function plan(turnsFile, ledgerFile) {
  const turns = [];
  for await (const line of payloads(turnsFile)) turns.push(identify(line));
  const recorded = readLedger(ledgerFile);
  const held = heldRows(turns, recorded);
  if (held.size !== recorded.size) {
    mkdirSync(dirname(ledgerFile), { recursive: true });
    const temp = `${ledgerFile}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, [...held].map((row) => row.join('\t') + '\n').join(''));
      renameSync(temp, ledgerFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  async function* due() {
    let index = 0;
    for await (const line of payloads(turnsFile)) {
      const { id, hash } = turns[index++];
      if (!held.has(id)) yield Buffer.concat([Buffer.from(`${id}\t${hash}\t`), line, Buffer.from('\n')]);
    }
    yield Buffer.from(`#end\t${turns.length}\n`);
  }
  await pipeline(Readable.from(due()), process.stdout);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [command, turnsFile, ledgerFile] = process.argv.slice(2);
  if (command !== 'plan' || !turnsFile || !ledgerFile) {
    console.error('Usage: turn-ledger.js plan <turns.jsonl> <ledger.tsv>');
    process.exitCode = 2;
  } else {
    await plan(turnsFile, ledgerFile);
  }
}
