#!/usr/bin/env node
// `npm test`: the public unit suite in one command, on any platform.
//
//   npm test                                   every tests/unit/*.test.js
//   npm test -- tests/unit/focus.test.js       named files only
//
// It does three things a bare `node --test tests/unit/*.test.js` leaves to
// the caller:
//   - removes inherited agent session ids, so a run started inside a Claude
//     Code or Codex session cannot attribute fixture rows to that session;
//   - checks the Explorer's dependencies are installed, because some unit
//     tests import explorer/server/app.js and fail with a bare module error
//     otherwise;
//   - expands the file list itself, so it works in shells without globbing.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Same list as docs/TESTING.md, "Running the suite".
const SESSION_VARS = [
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_AGENT',
  'CURSOR_CONVERSATION_ID',
  'CARTOGRAPHER_SESSION_ID',
];

export function unitTestFiles(dir = path.join(root, 'tests', 'unit')) {
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.test.js'))
    .sort()
    .map((name) => path.join('tests', 'unit', name));
}

export function cleanEnv(env = process.env) {
  const out = { ...env };
  for (const name of SESSION_VARS) delete out[name];
  return out;
}

function main() {
  if (!fs.existsSync(path.join(root, 'explorer', 'node_modules', 'express'))) {
    console.error('Explorer dependencies are missing. Run `npm run setup` first, then `npm test`.');
    process.exit(2);
  }
  const named = process.argv.slice(2);
  const files = named.length ? named : unitTestFiles();
  if (!files.length) {
    console.error('No test files found under tests/unit.');
    process.exit(2);
  }
  const child = spawn(process.execPath, ['--test', ...files], {
    cwd: root,
    env: cleanEnv(),
    stdio: 'inherit',
  });
  child.on('error', (err) => {
    console.error(`Could not start the test runner: ${err.message}`);
    process.exit(2);
  });
  child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
