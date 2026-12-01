/** Bounded current project instructions for code requests; no history or network IO. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const FILE_BYTES = 65536;
const TOTAL_BYTES = 262144;
const HEADER = 'Current project instruction excerpts (selected, not complete instructions). Sources follow root-to-cwd order; AGENTS.override.md replaces AGENTS.md in the same directory. CLAUDE.md is additional repository guidance. Inspect full files and any deeper instructions before editing. Omitted lines may contain relevant constraints.\n';
const EMPTY = reason => ({ context: '', sources: [], reason });
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};

export function isProjectCodePrompt(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 16000) return false;
  // Do not treat quoted requests, transcripts, fenced examples, or logs as commands.
  const request = prompt.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/~~~[\s\S]*?(?:~~~|$)/g, '')
    .split('\n').filter(line => !/^\s*(?:>|["“']|(?:user|assistant|system|error|info|debug):|\[?\d{4}-\d\d-\d\d)/i.test(line)).join(' ').trim();
  if (/^(?:(?:please|can you|could you|would you)\s+)*(?:give me|show me)\b/i.test(request) && /\b(?:we (?:wrote|used|created|implemented)|last time|previous|earlier|test results)\b/i.test(request)) return false;
  const command = /^(?:(?:please|can you|could you|would you|let['’]?s)\s+)*(?:write|give me|show me|create|generate|implement|add|fix|change|update|refactor|replace|remove|make|build)\b/i;
  const code = /\b(?:code|snippet|javascript|typescript|python|rust|bash|shell|powershell|sql|function|method|parser|tests?|component|module|api|hook|handler|implementation|bug|endpoint)\b|\b[A-Za-z_$][\w$]*\s*\([^)]*\)|\b[\w/-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|rs|go|swift|cpp)\b/i;
  return command.test(request) && code.test(request);
}

function readInstruction(file, root, remaining) {
  let fd;
  try {
    // Reject all symlinked instruction files, including in-repo aliases. Directory
    // realpaths are checked independently to prevent ancestor symlink escapes.
    if (!fs.lstatSync(file).isFile() || !inside(root, fs.realpathSync(file))) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || remaining <= 0) return null;
    const size = Math.min(stat.size, FILE_BYTES, remaining);
    const buffer = Buffer.alloc(size);
    const bytes = fs.readSync(fd, buffer, 0, size, 0);
    let text = buffer.subarray(0, bytes).toString('utf8');
    const truncated = bytes < stat.size;
    // A partial final line is not an exact source excerpt.
    if (truncated) text = text.slice(0, Math.max(0, text.lastIndexOf('\n')));
    return { path: file, text, bytes, readTruncated: truncated };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function blocksFor(source, prompt) {
  const lines = source.text.split('\n');
  const tokens = new Set(prompt.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) || []);
  const headings = [];
  const blocks = [];
  let current = [], start = 1, fence = '';
  function flush() {
    if (!current.some(line => line.trim())) { current = []; return; }
    const text = current.join('\n');
    const ancestry = headings.join(' ');
    const normative = /\b(?:rules?|preferences?|conventions?|constraints?|anti-patterns?|guidelines?|coding|standards?)\b/i.test(ancestry);
    const strong = /\b(?:anti-patterns?|critical|required|must|never|avoid)\b/i.test(ancestry);
    const overlap = [...tokens].filter(token => text.toLowerCase().includes(token)).length;
    blocks.push({ start, end: start + current.length - 1, lines: current, score: (normative ? 70 : 0) + (strong ? 35 : 0) + Math.min(overlap, 10) + (/\b(?:must|never|always|do not|required)\b/i.test(text) ? 15 : 0) });
    current = [];
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    const heading = !fence && line.match(/^(#{1,6})\s+(.+)/);
    if (heading) {
      flush();
      headings.length = heading[1].length - 1;
      headings.push(heading[2]);
    }
    if (!current.length) start = i + 1;
    // Keep excerpts as complete source lines, with bounded individual blocks.
    if (current.join('\n').length + line.length > 1400) { flush(); start = i + 1; }
    if (line.length <= 1400) current.push(line);
    if (marker) fence = fence ? (marker[1][0] === fence[0] && marker[1].length >= fence.length ? '' : fence) : marker[1];
    if (!fence && !line.trim()) flush();
  }
  flush();
  return blocks.sort((a, b) => b.score - a.score || a.start - b.start);
}

function render(sources) {
  return HEADER + sources.filter(source => source.selected.length).map(source => {
    const excerpts = [...source.selected].sort((a, b) => a.start - b.start);
    return `\nSource: ${source.path}\n[Selected excerpts; intervening/unselected lines omitted${source.readTruncated ? '; source read capped' : ''}.]\n` + excerpts.map(block => `Lines ${block.start}-${block.end}:\n${block.lines.map((line, i) => `${block.start + i}: ${line}`).join('\n')}`).join('\n[...]\n');
  }).join('\n');
}

export function projectGuidance({ cwd, prompt, maxChars = 6000 } = {}) {
  if (!isProjectCodePrompt(prompt)) return EMPTY('not_code_request');
  const budget = Number.isFinite(maxChars) ? Math.min(24000, Math.floor(maxChars)) : 6000;
  if (budget < 512) return EMPTY('budget_too_small');
  let root, directory;
  try {
    directory = fs.realpathSync(cwd);
    if (!fs.statSync(directory).isDirectory()) return EMPTY('invalid_cwd');
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    // Git environment overrides must not redirect a cwd-scoped lookup elsewhere.
    for (const key of Object.keys(env)) if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|CEILING_DIRECTORIES|CONFIG.*)$/.test(key)) delete env[key];
    root = fs.realpathSync(execFileSync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { env, encoding: 'utf8', timeout: 1000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    if (!inside(root, directory)) return EMPTY('outside_git_root');
  } catch { return EMPTY('no_git_root'); }
  const chain = [];
  for (let cursor = directory; ; cursor = path.dirname(cursor)) {
    chain.unshift(cursor);
    if (cursor === root) break;
    if (chain.length >= 16 || path.dirname(cursor) === cursor) return EMPTY('scope_too_deep');
  }
  const sources = [];
  let remaining = TOTAL_BYTES;
  // Read nearest scopes first so large root documents cannot consume the entire
  // IO budget before a local override. Presentation remains root-to-cwd below.
  for (const directory of [...chain].reverse()) {
    const override = readInstruction(path.join(directory, 'AGENTS.override.md'), root, remaining);
    if (override) remaining -= override.bytes;
    const agents = override?.text.trim() ? override : readInstruction(path.join(directory, 'AGENTS.md'), root, remaining);
    if (agents) { sources.push(agents); if (agents !== override) remaining -= agents.bytes; }
    const claude = readInstruction(path.join(directory, 'CLAUDE.md'), root, remaining);
    if (claude) { sources.push(claude); remaining -= claude.bytes; }
  }
  if (!sources.length) return EMPTY('no_project_instructions');
  sources.sort((a, b) => chain.indexOf(path.dirname(a.path)) - chain.indexOf(path.dirname(b.path)) || path.basename(a.path).localeCompare(path.basename(b.path)));
  for (const source of sources) { source.blocks = blocksFor(source, prompt); source.selected = []; }
  // Give every source an opportunity, nearest scope first, then fill by relevance.
  const first = [...sources].reverse().flatMap(source => source.blocks.slice(0, 1).map(block => ({ source, block })));
  const rest = sources.flatMap(source => source.blocks.slice(1).map(block => ({ source, block }))).sort((a, b) => b.block.score - a.block.score || sources.indexOf(b.source) - sources.indexOf(a.source) || a.block.start - b.block.start);
  for (const { source, block } of [...first, ...rest]) {
    source.selected.push(block);
    if (render(sources).length > budget) source.selected.pop();
  }
  if (!sources.some(source => source.selected.length)) return EMPTY('budget_too_small');
  return {
    context: render(sources), reason: 'project_instructions',
    sources: sources.filter(source => source.selected.length).map(source => ({ path: source.path, ranges: [...source.selected].sort((a, b) => a.start - b.start).map(({ start, end }) => ({ start, end })), truncated: true, readTruncated: source.readTruncated })),
  };
}
