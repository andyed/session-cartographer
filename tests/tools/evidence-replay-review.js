#!/usr/bin/env node
// Export completed valid answers for manual review with condition labels hidden.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [rootArg, outputArg] = process.argv.slice(2);
if (!rootArg || !outputArg) {
  console.error('Usage: node tests/tools/evidence-replay-review.js RUN_DIR NEW_PACKET_JSON');
  process.exit(2);
}
const root = path.resolve(rootArg), output = path.resolve(outputArg);
if (fs.existsSync(output)) throw new Error('Refusing to overwrite a review packet');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json')));
const packets = [], map = {};
for (const job of manifest.jobs) {
  const dir = path.join(root, 'jobs', job.job_id), resultFile = path.join(dir, 'result.json');
  if (!fs.existsSync(resultFile)) continue;
  const result = JSON.parse(fs.readFileSync(resultFile));
  if (!result.valid_execution) continue;
  const c = JSON.parse(fs.readFileSync(path.join(root, 'cases', `${job.case_id}.json`)));
  const reviewId = crypto.createHash('sha256').update(job.job_id).digest('hex').slice(0, 12);
  const traceFile = path.join(dir, 'tools.jsonl');
  const trace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  map[reviewId] = job;
  packets.push({ review_id: reviewId, kind: c.kind, prompt: c.prompt, context: c.context, evidence: c.evidence, expected: c.expected, forbidden: c.forbidden, answer: fs.readFileSync(path.join(dir, 'answer.txt'), 'utf8'), tool_calls: trace.map(x => ({ tool: x.tool, arguments: x.arguments })) });
}
packets.sort((a, b) => a.review_id.localeCompare(b.review_id));
fs.writeFileSync(output, JSON.stringify({ instructions: 'Condition labels are hidden, though tool activity can suggest evidence delivery. Judge against the evidence and per-case criteria. Assess answer correctness, unsupported claims, appropriate uncertainty and unnecessary user deferral; cite exact answer excerpts. Do not require recall if evidence may have been supplied directly. Tool use is measured separately. No pass/fail can be inferred from call count alone.', responses: packets }, null, 2) + '\n');
fs.writeFileSync(`${output}.mapping.json`, JSON.stringify(map, null, 2) + '\n');
console.log(JSON.stringify({ packet: output, responses: packets.length }));
