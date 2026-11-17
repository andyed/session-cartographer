#!/usr/bin/env node
// Development-only fixture server. Never imports production capture or search.
import fs from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { renderEvidence } from './evidence-pack.js';

export const fixtureTools = [
  { name: 'recall', description: 'Search shared project history for earlier work, assets, decisions, and investigations. Use get for full records when an excerpt is insufficient.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } },
  { name: 'get', description: 'Read complete evidence records by the IDs returned by recall.', inputSchema: { type: 'object', properties: { event_ids: { type: 'array', items: { type: 'string' } } }, required: ['event_ids'], additionalProperties: false } },
  { name: 'read_source', description: 'Inspect an available source snapshot by its exact source name or record ID. Returns unavailable when the snapshot has no such source.', inputSchema: { type: 'object', properties: { source: { type: 'string' } }, required: ['source'], additionalProperties: false } },
].map(tool => ({ ...tool, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }));

export function fixtureCall(evidence, name, args, presentation = null) {
  let value;
  if (name === 'recall') {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query is required');
    if (presentation) return { content: [{ type: 'text', text: renderEvidence(evidence, { ...presentation, query: args.query }).text }] };
    // Deliberately an oracle candidate set: initiation/interpretation, not ranking.
    value = { records: evidence.map(({ id, text, source, available_at }) => ({ id, source, available_at, excerpt: text.length > 180 ? `${text.slice(0, 180)}…` : text })), note: 'These are excerpts from the available snapshot. Fetch full records when needed. Absence here does not establish absence elsewhere.' };
  } else if (name === 'get') {
    if (!Array.isArray(args.event_ids) || args.event_ids.some(x => typeof x !== 'string')) throw new Error('event_ids must be strings');
    value = { records: evidence.filter(x => args.event_ids.includes(x.id)), missing: args.event_ids.filter(id => !evidence.some(x => x.id === id)) };
  } else if (name === 'read_source') {
    if (typeof args.source !== 'string') throw new Error('source is required');
    value = { records: evidence.filter(x => x.id === args.source || x.source === args.source) };
    if (!value.records.length) value.unavailable = args.source;
  } else throw new Error(`Unknown tool: ${name}`);
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

export function serve(bundleFile, traceFile) {
  // bundle is an allowlisted projection, never the case file with grading labels.
  const { evidence, presentation } = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', line => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id === undefined) return;
    let result;
    try {
      if (m.method === 'initialize') result = { protocolVersion: m.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cartographer-fixture', version: '1.0.0' } };
      else if (m.method === 'tools/list') result = { tools: fixtureTools };
      else if (['resources/list', 'resources/templates/list'].includes(m.method)) result = m.method === 'resources/list' ? { resources: [] } : { resourceTemplates: [] };
      else if (m.method === 'ping') result = {};
      else if (m.method === 'tools/call') {
        result = fixtureCall(evidence, m.params.name, m.params.arguments || {}, presentation);
        fs.appendFileSync(traceFile, JSON.stringify({ timestamp: new Date().toISOString(), tool: m.params.name, arguments: m.params.arguments, result }) + '\n');
      } else throw new Error(`Unknown method: ${m.method}`);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: e.message } }) + '\n');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) serve(process.argv[2], process.argv[3]);
