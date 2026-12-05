// Shared fakes for the browser-index tests: a fake Web Worker that the run client can be given, and helpers that seed the
// saved-index store. Not a test file itself (no .test. in its name).
import "fake-indexeddb/auto";
import { resetIndexClientForTests, setIndexWorkerFactory, type IndexWorkerLike } from "../src/indexClient";
import { resetIndexStoreForTests, saveIndex } from "../src/indexStore";

export const SHA = "a".repeat(40);
export const SHA2 = "b".repeat(40);

export const META = { capturedAt: "2026-11-10T00:00:00Z", commit: SHA, nodes: 10, edges: 4, files: 1 };

export const PROJECT_JSON = {
  project: { id: "x", name: "x", addedAt: "t", source: { kind: "path", path: "/local" }, allowBuildTools: false, status: "idle", queued: false },
  overview: { project: {} },
};

/** An index's files.json (the export's file list, a FileEntry per file) for the given paths, in the order given. */
export function filesJson(...paths: string[]): string {
  return JSON.stringify(paths.map((path) => ({ path, size: 1, functions: 0, types: 0, findings: 0 })));
}

/** The request the page posted to the worker. */
type Posted = Record<string, unknown> & { id: string };

/** A Web Worker stand-in: records what the page posts, and lets a test send it messages or a crash. */
export class FakeWorker implements IndexWorkerLike {
  static made: FakeWorker[] = [];
  readonly url: string;
  readonly posted: Posted[] = [];
  terminated = false;
  private readonly listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWorker.made.push(this);
  }

  postMessage(message: unknown): void {
    this.posted.push(message as Posted);
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  /** Sends a message from the worker to the page. */
  send(message: Record<string, unknown>): void {
    for (const listener of this.listeners.get("message") ?? []) listener({ data: message });
  }

  /** The worker fails to load or throws: the page sees an error event. */
  crash(): void {
    for (const listener of this.listeners.get("error") ?? []) listener({});
  }

  /** The first request the page posted to this worker. */
  get request(): Posted {
    const first = this.posted[0];
    if (!first) throw new Error("the page posted no request to this worker");
    return first;
  }
}

/** Makes every run start a FakeWorker. Call in beforeEach; reset with resetFakes in afterEach. */
export function useFakeWorkers(): void {
  FakeWorker.made = [];
  setIndexWorkerFactory((url) => new FakeWorker(url));
}

/** The worker's done message for the request it received. */
export function doneFor(
  worker: FakeWorker,
  over: { sha?: string; ref?: string; private?: boolean; files?: Record<string, string>; meta?: typeof META } = {},
): void {
  const req = worker.request;
  worker.send({
    type: "done",
    id: req.id,
    owner: String(req.owner),
    repo: String(req.repo),
    sha: over.sha ?? SHA,
    ...(over.ref !== undefined ? { ref: over.ref } : {}),
    private: over.private ?? req.private === true,
    files: over.files ?? { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("src/index.ts") },
    meta: over.meta ?? META,
  });
}

/** The worker's error message for the request it received. */
export function errorFor(worker: FakeWorker, code: string, message: string, retryAfter?: number): void {
  worker.send({ type: "error", id: worker.request.id, code, message, ...(retryAfter !== undefined ? { retryAfter } : {}) });
}

/** Writes a finished index straight into the saved-index store, as a previous visit would have left it. */
export async function seedIndex(over: { owner: string; repo: string; sha: string; private?: boolean; ref?: string; files?: Record<string, string> }): Promise<string> {
  const id = `${over.private ? "ghp" : "gh"}~${over.owner}~${over.repo}~${over.sha}`;
  await saveIndex({
    id,
    owner: over.owner,
    repo: over.repo,
    sha: over.sha,
    ...(over.ref !== undefined ? { ref: over.ref } : {}),
    private: over.private === true,
    meta: META,
    files: over.files ?? { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("src/index.ts") },
  });
  return id;
}

/** Clears runs, memory copies, owner records and the saved store between tests. */
export async function resetFakes(): Promise<void> {
  resetIndexClientForTests();
  await resetIndexStoreForTests();
}
