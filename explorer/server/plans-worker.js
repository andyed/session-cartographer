import { parentPort } from 'node:worker_threads';
import { buildPortfolioSnapshot, discoverPlanRepos, readPlanDocumentSlot } from './plans-model.js';

// Runs plan discovery, TOML/JSON parsing, Git trailer scanning, and bounded
// document reads off the Explorer's main thread: open(2) or git under
// ~/Documents/dev can park on a macOS TCC privacy prompt or slow disk.
parentPort.on('message', async ({ id, action, root, repo, item, slot }) => {
  try {
    let result;
    if (action === 'discover') {
      result = discoverPlanRepos(root);
    } else if (action === 'doc') {
      result = await readPlanDocumentSlot(root, { repo, item, slot });
    } else {
      result = await buildPortfolioSnapshot(root, { wantedRepo: repo || null });
    }
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: {
        status: error.status || 500,
        message: error.status ? error.message : (error.message || 'Plan read failed'),
      },
    });
  }
});
