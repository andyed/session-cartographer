import { projectMemoryScope } from '../../shared/activity-scope.js';

function check(valid) {
  if (!valid) throw new Error('Incomplete Memory update. Retry to reload this window.');
}

// Rebuild the same inputs used by local time, provider, file and cohort filters.
// Rows reused by a patch are immutable, including while the user is brushing.
function unpack(meta, rows) {
  const sessions = [], files = Object.create(null), evidenceIndex = [];
  for (const [tag, value, ...args] of rows) {
    switch (tag) {
      case 'session':
        sessions.push({ ...value, metrics: { tokens: args[0] }, tokenSeries: [] });
        files[value.id] = [];
        break;
      case 'usage': sessions.at(-1).tokenSeries.push(value); break;
      case 'file': files[sessions.at(-1).id].push({ ...value, edits: [] }); break;
      case 'edit': files[sessions.at(-1).id].at(-1).edits.push(value); break;
      case 'event': {
        const [id, sessionId, project, provider, category, type, note, outcome, handoff] = args;
        evidenceIndex.push({
          t: value, id, sessionId, project, provider, category, type,
          text: typeof note === 'string' ? note : '', hasNote: Boolean(note),
          evidence: outcome ? [category, 'outcome'] : [category], handoff,
        });
        break;
      }
      default: check(false);
    }
  }
  check(evidenceIndex.length === meta.total && sessions.length === meta.counts.sessions);
  return projectMemoryScope({ ...meta, sessions, files, evidenceIndex }, meta.scope);
}

async function readPages(request, params, prior) {
  const query = new URLSearchParams(params);
  query.set('format', 'desk-v1');
  if (prior) query.set('base', prior.cursor);
  const first = await request(query);
  // A still-running older Turbo ignores the opt-in and returns legacy state.
  if (first.sessions && !first.format) return { snapshot: first, cursor: null };
  if (first.format === 'desk-v1' && first.advance) {
    check(first.advance === prior?.cursor && first.from >= prior.seed.start && first.from <= first.through);
    // Keep the original cursor's rows intact. A later patch may refer to
    // positions before the rolling window's current left edge.
    const { seed } = prior;
    const snapshot = projectMemoryScope(seed, { from: first.from, through: first.through });
    snapshot.snapshotAt = first.snapshotAt;
    snapshot.source = { ...seed.source, snapshotAt: first.snapshotAt };
    return { ...prior, snapshot };
  }
  check(first.format === 'desk-v1' && first.cursor && first.meta && first.page === 0);
  check(first.base === null || (prior && first.base === prior.cursor));
  const rows = [];
  let part = first;
  for (;;) {
    check(part.cursor === first.cursor && part.count === first.count && part.base === first.base && Array.isArray(part.ops));
    for (const op of part.ops) {
      check(Array.isArray(op));
      if (typeof op[0] === 'string') rows.push(op);
      else {
        const [start, count] = op;
        check(first.base && Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(count) && count > 0
          && start + count <= prior.rows.length && rows.length + count <= first.count);
        for (let i = start; i < start + count; i++) rows.push(prior.rows[i]);
      }
    }
    if (!part.more) break;
    check(part.ops.length && rows.length < first.count);
    const page = part.page + 1;
    part = await request(new URLSearchParams({ format: 'desk-v1', cursor: first.cursor, page }));
    check(part.page === page);
  }
  check(rows.length === first.count);
  const seed = unpack(first.meta, rows);
  seed.deskDetail = { inspect: params.get('inspect'), find: params.has('find'), chart: params.has('chart') };
  return { cursor: first.cursor, rows, seed, snapshot: seed };
}

// Publish only a complete generation. A restart or eviction between pages
// invalidates the transfer, so retry once without the old cursor.
export async function readMemoryUpdate(request, params, previous) {
  try { return await readPages(request, params, previous?.cursor ? previous : null); }
  catch (error) {
    if (error.status !== 409) throw error;
    return readPages(request, params, null);
  }
}
