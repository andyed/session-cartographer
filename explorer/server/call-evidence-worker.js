import { parentPort, workerData } from 'node:worker_threads';
import { scanCallEvidenceTranscript } from '../../scripts/codex-call-evidence.js';

// Each scanner reports an unreadable file instead of throwing, so one bad
// transcript cannot cost the others their evidence.
const results = [];
for (const file of workerData.files) results.push(await scanCallEvidenceTranscript(file));
parentPort.postMessage(results);
