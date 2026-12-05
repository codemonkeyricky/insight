/** node:worker_threads: the browser has Web Workers, not Node threads. Constructing a Worker throws; importing does not. */

export const isMainThread = true;
export const parentPort = null;
export const workerData = null;

export class Worker {
  constructor(_file: unknown, _options?: unknown) {
    throw new Error("worker_threads.Worker is not available in the browser; use a browser Worker");
  }
}
