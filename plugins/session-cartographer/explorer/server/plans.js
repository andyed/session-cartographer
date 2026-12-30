import { Worker } from 'node:worker_threads';

// First portfolio scan across 25+ Git repositories runs git log for trailer
// commits once (then hits the HEAD-keyed cache in <10 ms); 15 s leaves margin
// for a cold workspace while still bounding any macOS TCC open(2) stall.
const STALL_MS = 15_000;

export class PlansReadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const spawnWorker = () => new Worker(new URL('./plans-worker.js', import.meta.url));

export function createPlansReader({ spawn = spawnWorker, stallMs = STALL_MS } = {}) {
  let worker = null;
  let nextId = 1;
  const pending = new Map();

  const failAll = (error) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };

  const retire = (error) => {
    const current = worker;
    worker = null;
    if (current) {
      current.removeAllListeners();
      current.unref?.();
      void current.terminate?.();
    }
    failAll(error);
  };

  const ensure = () => {
    if (worker) return worker;
    worker = spawn();
    worker.unref?.();
    worker.on('message', ({ id, result, error }) => {
      const req = pending.get(id);
      if (!req) return;
      pending.delete(id);
      clearTimeout(req.timer);
      if (error) req.reject(new PlansReadError(error.status || 500, error.message));
      else req.resolve(result);
    });
    worker.on('error', () => retire(new PlansReadError(500, 'Plan worker failed.')));
    worker.on('exit', () => {
      if (worker) retire(new PlansReadError(500, 'Plan worker exited unexpectedly.'));
    });
    return worker;
  };

  function request(payload) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(
        () => retire(new PlansReadError(503, 'Reading roadmap files stalled (possible macOS folder permission prompt). Retry when ready.')),
        stallMs,
      );
      pending.set(id, { resolve, reject, timer });
      ensure().postMessage({ id, ...payload });
    });
  }

  return {
    request,
    close: () => retire(new PlansReadError(503, 'Plans reader closed.')),
  };
}
