#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli } from './doc-routing.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
cli(process.argv.slice(2), root, ['docs']);
