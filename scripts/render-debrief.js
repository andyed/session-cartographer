#!/usr/bin/env node
/**
 * Render a /wrapup record as a debrief: frontmatter plus Did / Decided / Next /
 * Gotchas / Open questions, at most 40 lines.
 *
 *   node scripts/render-debrief.js --event <event_id>
 *   node scripts/render-debrief.js --session <session_id>   # newest wrapup of it
 *
 * The record stays the source of truth; this is its reading copy, shown to the
 * person at the end of /wrapup. The shape follows the debrief format in
 * Atreyu8/agent-session-memory (PROMPT.md, Phase 1 step 3). The 40-line cap is
 * a reading budget: when the record holds more, the tail of the longest
 * section is cut first and the cut is counted, never silently dropped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEV = process.env.CARTOGRAPHER_DEV_DIR || path.join(process.env.HOME, 'Documents/dev');
const MILESTONES = process.env.CARTOGRAPHER_MILESTONES || path.join(DEV, 'session-milestones.jsonl');
const MAX_LINES = 40;

const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : '';
};
const EVENT = valueAfter('--event');
const SESSION = valueAfter('--session');

function readWrapups(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    if (!line.includes('"session_wrapup"')) return [];
    try {
      const row = JSON.parse(line);
      return row.milestone === 'session_wrapup' ? [row] : [];
    } catch { return []; }
  });
}

const list = (value) => (Array.isArray(value) ? value : [])
  .filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());

/** The debrief lines for one wrapup record, cut to MAX_LINES. */
export function renderDebrief(event, maxLines = MAX_LINES) {
  const front = [
    '---',
    `session: ${event.session_id || 'unknown'}`,
    `harness: ${event.provider || 'unknown'}`,
    `date: ${String(event.timestamp || '').slice(0, 10) || 'unknown'}`,
    `repo: ${event.project || 'unknown'}`,
    `branch: ${event.git_branch || 'none'}`,
    event.window?.start || event.window?.end
      ? `window: ${event.window?.start || '?'} → ${event.window?.end || '?'}` : null,
    list(event.roadmap_items).length ? `roadmap_items: ${list(event.roadmap_items).join(', ')}` : null,
    list(event.prs).length ? `prs: ${list(event.prs).join(', ')}` : null,
    `event: ${event.event_id || 'unknown'}`,
    '---',
  ].filter((line) => line !== null);

  // Empty sections are left out, as the format asks.
  const sections = [
    ['Did', event.description ? [event.description] : [], false],
    ['Decided', list(event.decisions), true],
    ['Next', list(event.unresolved), true],
    ['Gotchas', list(event.gotchas), true],
    ['Open questions', list(event.open_questions), true],
  ].filter(([, items]) => items.length);

  const size = (secs) => front.length + secs.reduce((n, [, items]) => n + 2 + items.length, 0);
  const shown = sections.map(([title, items, bullets]) => [title, [...items], bullets, 0]);
  // Over budget: take the last item of the longest bulleted section, one at a
  // time, keeping at least one item in each. A "… N more" line replaces them.
  while (size(shown) + shown.filter((s) => s[3] > 0).length > maxLines) {
    const longest = shown.filter((s) => s[2] && s[1].length > 1)
      .sort((a, b) => b[1].length - a[1].length)[0];
    if (!longest) break;
    longest[1].pop();
    longest[3] += 1;
  }

  const body = shown.flatMap(([title, items, bullets, cut]) => [
    '',
    `## ${title}`,
    ...items.map((item) => (bullets ? `- ${item}` : item)),
    ...(cut ? [`- … ${cut} more (/remember --get ${event.event_id})`] : []),
  ]);
  return [...front, ...body];
}

// fileURLToPath, not URL.pathname: on Windows the pathname is /C:/..., which
// never equals the resolved argv path, so the CLI printed nothing there.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  if (!EVENT && !SESSION) {
    console.error('usage: render-debrief.js --event <event_id> | --session <session_id>');
    process.exit(64);
  }
  const rows = readWrapups(MILESTONES)
    .filter((row) => (EVENT ? row.event_id === EVENT : row.session_id === SESSION))
    .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
  const event = rows.at(-1);
  if (!event) {
    console.error(`no session_wrapup found for ${EVENT ? `event ${EVENT}` : `session ${SESSION}`}`);
    process.exit(1);
  }
  console.log(renderDebrief(event).join('\n'));
}
