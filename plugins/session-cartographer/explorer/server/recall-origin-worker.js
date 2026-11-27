import { parentPort, workerData } from 'node:worker_threads';
import { scanSessionPrompts } from '../../scripts/recall-origin.js';

// Transcripts are read here, never on the request thread: a Claude transcript
// runs to tens of megabytes and a Codex rollout is often zstd-compressed.
const results = [];
for (const { file, provider } of workerData.files) {
  results.push(await scanSessionPrompts(file, provider));
}
parentPort.postMessage(results);
