// A Node MCP host can run without jq on Windows. With an explicit call ID,
// access attribution needs only the exact serve, never prior-access inference.
// The shell still owns the one atomic append of the complete batch.
import fs from 'node:fs';
import readline from 'node:readline';
import { isResolved } from './sentinels.js';

const [served, ids, timestamp, session_id, provider, session_source, purpose, explicit, source, access_batch_id] = process.argv.slice(2);
if (!explicit || !ids || !access_batch_id) throw new Error('Missing explicit access context');
const hits = new Set();
if (isResolved(session_id) && served && fs.existsSync(served)) {
  for await (const line of readline.createInterface({ input: fs.createReadStream(served), crlfDelay: Infinity })) {
    if (!line.includes(explicit)) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row?.session_id === session_id && row.purpose === purpose && row.call_id === explicit) hits.add(row.event_id);
  }
}
const timestamp_ms = Date.now();
for (const [index, event_id] of ids.split(' ').entries()) {
  const attribution_status = !isResolved(session_id) ? 'no_session' : hits.has(event_id) ? 'explicit' : 'invalid_call';
  if (attribution_status !== 'explicit') console.error('cartographer-search: ' + event_id + ' access has no search attribution (' + attribution_status + ')');
  console.log(JSON.stringify({ event_id, timestamp, timestamp_ms, session_id, provider, session_source, purpose,
    source, access_batch_id, access_ordinal: index + 1, requested_call_id: explicit, attribution_status,
    ...(attribution_status === 'explicit' ? { call_id: explicit } : {}) }));
}
