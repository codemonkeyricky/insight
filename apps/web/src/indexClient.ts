// Runs one index in the visitor's browser: a Web Worker (apps/browser-indexer) fetches and indexes the repository, and the
// finished export is kept in IndexedDB (indexStore.ts). One worker per run. A request for a run that is still going gets that
// run back, so two requests for the same repository and commit share one worker. Nothing here talks to the server.
//
// A finished index that cannot be kept (no IndexedDB, private browsing, quota) is still returned to the caller and kept in
// memory for this tab (unsavedIndex), so it stays viewable until the tab closes.
import type { DoneMessage, IndexRequest, WorkerToPage } from "@insight/browser-indexer/protocol";
import { deleteIndex, deletePrivateIndexes, saveIndex, type IndexMeta } from "./indexStore";

/** The boot module that starts the indexer worker. The vite base is respected. */
export const WORKER_BOOT_URL = `${import.meta.env.BASE_URL}indexer/boot.js`;

const SHA = /^[0-9a-f]{40}$/;
const MAX_UNSAVED = 4;
const OWNERS_KEY = "insight.privateIndexOwners";

/** The part of a Worker a run uses. A real Worker has all of it; tests pass a fake. */
export interface IndexWorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

/** A failed or cancelled run. `code` is the worker's code, or one of the page's: cancelled, worker_failed, worker_unavailable, auth_required, bad_request. */
export class IndexRunError extends Error {
  readonly code: string;
  /** Seconds to wait before a retry, when the source asked for one (a rate limit). */
  readonly retryAfter?: number;

  constructor(code: string, message: string, retryAfter?: number) {
    super(message);
    this.name = "IndexRunError";
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export interface IndexRunRequest {
  owner: string;
  repo: string;
  /** A commit SHA or a branch/tag name. Omitted: the repository's default branch. A private run needs a 40-hex SHA, unless resolveRef is given. */
  ref?: string;
  /** True for a private repository: the worker reads it with the signed-in user's access. */
  private?: boolean;
  /** The signed-in account's login. Required for a private run; it becomes the index's owner. */
  account?: string;
  /**
   * A private run for a branch, a tag or the default branch: the commit is resolved first, by this call (it gets the run's
   * signal, which a cancel aborts). The run then starts at that commit and keeps the ref's name, as a public run does.
   */
  resolveRef?: (signal: AbortSignal) => Promise<{ sha: string; ref: string }>;
}

export interface RunProgress {
  phase: string;
  done?: number;
  total?: number;
  bytes?: number;
}

/** A finished run. `saved` is false when the index could only be kept in this tab (saveError says why). */
export interface IndexedRun {
  id: string;
  owner: string;
  repo: string;
  sha: string;
  ref?: string;
  private: boolean;
  /** The signed-in account that ran a private index. Undefined for a public one. */
  account?: string;
  meta: IndexMeta;
  files: Record<string, string>;
  saved: boolean;
  saveError?: string;
}

/** A finished index held in memory because it could not be saved. */
export interface UnsavedIndex extends IndexedRun {}

export type RunState = "running" | "done" | "failed" | "cancelled";

export interface IndexRun {
  readonly key: string;
  readonly request: IndexRunRequest;
  readonly state: RunState;
  /** The latest progress message, or undefined before the first one. */
  readonly progress: RunProgress | undefined;
  /** The failure, when state is failed or cancelled. */
  readonly error: IndexRunError | undefined;
  /** Resolves with the finished index; rejects with an IndexRunError on failure or cancel. */
  readonly result: Promise<IndexedRun>;
  /** Calls listener with each progress message. Returns a function that stops the calls. */
  onProgress(listener: (progress: RunProgress) => void): () => void;
  /** Stops the worker and rejects the run as cancelled. A finished run is not changed. */
  cancel(): void;
}

/** The default: a module Worker started from the boot module. Tests replace it with setIndexWorkerFactory. */
let createWorker: (url: string) => IndexWorkerLike = (url) => {
  if (typeof Worker === "undefined") throw new IndexRunError("worker_unavailable", "this browser cannot run the indexer (no Web Worker)");
  return new Worker(url, { type: "module" }) as unknown as IndexWorkerLike;
};

/** Replaces how runs start their worker. Pass undefined to restore the default. */
export function setIndexWorkerFactory(factory: ((url: string) => IndexWorkerLike) | undefined): void {
  createWorker = factory ?? defaultWorker;
}

const defaultWorker = createWorker;

const runs = new Map<string, Run>();
const unsaved = new Map<string, UnsavedIndex>();
let runSeq = 0;

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error && e.message !== "" ? e.message : fallback;
}

/** The key runs are shared by: the repository, the ref (or the default branch) and, for private, the account. */
export function runKey(req: IndexRunRequest): string {
  const who = req.private ? `${(req.account ?? "").toLowerCase()}:` : "";
  return `${req.private ? "p" : "g"}:${who}${req.owner.toLowerCase()}/${req.repo.toLowerCase()}@${req.ref ?? "@default"}`;
}

class Run implements IndexRun {
  readonly key: string;
  readonly request: IndexRunRequest;
  readonly result: Promise<IndexedRun>;
  private readonly runId: string;
  private current: RunState = "running";
  private latest: RunProgress | undefined;
  private failure: IndexRunError | undefined;
  private worker: IndexWorkerLike | undefined;
  private readonly abort = new AbortController();
  private readonly listeners = new Set<(progress: RunProgress) => void>();
  private resolveResult: (value: IndexedRun) => void = () => undefined;
  private rejectResult: (error: IndexRunError) => void = () => undefined;

  constructor(key: string, request: IndexRunRequest) {
    this.key = key;
    this.request = request;
    runSeq += 1;
    this.runId = `run-${runSeq}`;
    this.result = new Promise<IndexedRun>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
    // A caller that does not wait on the result must not see an unhandled rejection.
    this.result.catch(() => undefined);
  }

  get state(): RunState {
    return this.current;
  }

  get progress(): RunProgress | undefined {
    return this.latest;
  }

  get error(): IndexRunError | undefined {
    return this.failure;
  }

  onProgress(listener: (progress: RunProgress) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  cancel(): void {
    this.fail(new IndexRunError("cancelled", "the indexing run was cancelled"));
  }

  start(): void {
    const req = this.request;
    if (req.private && (req.account === undefined || req.account === "")) {
      this.fail(new IndexRunError("auth_required", "sign in to index a private repository"));
      return;
    }
    if (req.private && req.resolveRef !== undefined) {
      void this.resolveThenSpawn(req.resolveRef);
      return;
    }
    if (req.private && !SHA.test(req.ref ?? "")) {
      this.fail(new IndexRunError("bad_request", "a private index needs a 40-character commit SHA"));
      return;
    }
    this.spawn(req.private ? req.ref : undefined, req.private ? undefined : req.ref);
  }

  /** Resolves the private run's ref to a commit, then starts the worker there. A cancel during the resolve starts nothing. */
  private async resolveThenSpawn(resolveRef: (signal: AbortSignal) => Promise<{ sha: string; ref: string }>): Promise<void> {
    let answer: { sha: string; ref: string };
    try {
      answer = await resolveRef(this.abort.signal);
    } catch (e) {
      this.fail(e instanceof IndexRunError ? e : new IndexRunError("index_failed", messageOf(e, "the ref could not be resolved")));
      return;
    }
    if (this.current !== "running") return;
    if (!SHA.test(answer.sha)) {
      this.fail(new IndexRunError("index_failed", "the ref did not resolve to a commit"));
      return;
    }
    // A default-branch run records no ref name, as a public one does; a named ref keeps its name.
    this.spawn(answer.sha, this.request.ref !== undefined ? answer.ref : undefined);
  }

  /** Starts the worker for a run: a private run by its commit (sha), a public one by ref. */
  private spawn(sha: string | undefined, ref: string | undefined): void {
    const req = this.request;
    let worker: IndexWorkerLike;
    try {
      worker = createWorker(WORKER_BOOT_URL);
    } catch (e) {
      this.fail(e instanceof IndexRunError ? e : new IndexRunError("worker_unavailable", messageOf(e, "the indexer could not start")));
      return;
    }
    this.worker = worker;
    worker.addEventListener("message", (event) => this.onMessage(event.data));
    worker.addEventListener("error", () => this.fail(new IndexRunError("worker_failed", "the indexing worker stopped")));
    worker.addEventListener("messageerror", () => this.fail(new IndexRunError("worker_failed", "the indexing worker sent a message it could not read")));
    const message: IndexRequest = {
      type: "index",
      id: this.runId,
      owner: req.owner,
      repo: req.repo,
      private: req.private === true,
      url: `https://github.com/${req.owner}/${req.repo}`,
      ...(sha !== undefined ? { sha } : {}),
      ...(ref !== undefined ? { ref } : {}),
    };
    worker.postMessage(message);
  }

  private onMessage(data: unknown): void {
    if (this.current !== "running") return;
    const msg = data as Partial<WorkerToPage> | null;
    if (typeof msg !== "object" || msg === null || msg.id !== this.runId) return;
    if (msg.type === "progress") {
      const progress: RunProgress = { phase: msg.phase ?? "" };
      if (msg.done !== undefined) progress.done = msg.done;
      if (msg.total !== undefined) progress.total = msg.total;
      if (msg.bytes !== undefined) progress.bytes = msg.bytes;
      this.latest = progress;
      for (const listener of this.listeners) listener(progress);
    } else if (msg.type === "done") {
      void this.finish(msg as DoneMessage);
    } else if (msg.type === "error") {
      this.fail(new IndexRunError(msg.code ?? "index_failed", msg.message ?? "indexing failed", msg.retryAfter));
    }
  }

  private async finish(msg: DoneMessage): Promise<void> {
    this.stopWorker();
    const req = this.request;
    const id = `${msg.private ? "ghp" : "gh"}~${msg.owner}~${msg.repo}~${msg.sha}`;
    const account = msg.private ? req.account : undefined;
    const ref = msg.ref;
    const index: UnsavedIndex = {
      id,
      owner: msg.owner,
      repo: msg.repo,
      sha: msg.sha,
      ...(ref !== undefined ? { ref } : {}),
      private: msg.private,
      ...(account !== undefined ? { account } : {}),
      meta: msg.meta,
      files: msg.files,
      saved: true,
    };
    if (account !== undefined) recordPrivateOwner(id, account);
    try {
      await saveIndex({
        id,
        owner: msg.owner,
        repo: msg.repo,
        sha: msg.sha,
        ...(ref !== undefined ? { ref } : {}),
        private: msg.private,
        meta: msg.meta,
        files: msg.files,
      });
      unsaved.delete(id);
    } catch (e) {
      index.saved = false;
      index.saveError = messageOf(e, "the index could not be saved");
      keepUnsaved(index);
    }
    if (this.current !== "running") return;
    this.current = "done";
    this.resolveResult(index);
  }

  private fail(err: IndexRunError): void {
    if (this.current !== "running") return;
    this.current = err.code === "cancelled" ? "cancelled" : "failed";
    this.failure = err;
    this.abort.abort();
    this.stopWorker();
    this.rejectResult(err);
  }

  private stopWorker(): void {
    this.worker?.terminate();
    this.worker = undefined;
  }
}

function keepUnsaved(index: UnsavedIndex): void {
  unsaved.set(index.id, index);
  while (unsaved.size > MAX_UNSAVED) {
    const oldest = unsaved.keys().next().value as string;
    unsaved.delete(oldest);
  }
}

/**
 * Starts an index run, or returns the run already going for the same repository, ref (and account, for private). A run that
 * has finished does not count: asking again starts a new one.
 */
export function startIndexRun(req: IndexRunRequest): IndexRun {
  const key = runKey(req);
  const current = runs.get(key);
  if (current && current.state === "running") return current;
  const run = new Run(key, req);
  runs.set(key, run);
  run.start();
  return run;
}

/** The latest run for a request's key, finished or not. Undefined when none was started in this tab. */
export function latestRun(req: IndexRunRequest): IndexRun | undefined {
  return runs.get(runKey(req));
}

/** A finished index this tab holds in memory because it could not be saved. */
export function unsavedIndex(id: string): UnsavedIndex | undefined {
  return unsaved.get(id);
}

/** Account records of private indexes. Kept in localStorage; held in memory for this tab when there is no localStorage. */
let memoryOwners: Record<string, string> = {};

function ownerMap(): Record<string, string> {
  const store = globalThis.localStorage;
  if (!store) return memoryOwners;
  try {
    const raw = store.getItem(OWNERS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeOwnerMap(map: Record<string, string>): void {
  const store = globalThis.localStorage;
  if (!store) {
    memoryOwners = map;
    return;
  }
  try {
    store.setItem(OWNERS_KEY, JSON.stringify(map));
  } catch {
    // Storage is full or refused: the record is lost, so the index is not shown to anyone.
  }
}

function clearOwnerMap(): void {
  memoryOwners = {};
  try {
    globalThis.localStorage?.removeItem(OWNERS_KEY);
  } catch {
    // Nothing to clear.
  }
}

/** Records the account that saved a private index. Without a record, the index is never shown. */
export function recordPrivateOwner(id: string, login: string): void {
  writeOwnerMap({ ...ownerMap(), [id]: login });
}

/** The account that saved a private index, or undefined when it is not recorded. */
export function privateOwnerOf(id: string): string | undefined {
  const login = ownerMap()[id];
  return typeof login === "string" ? login : undefined;
}

/**
 * Removes every private index: the saved ones, the ones held in memory, the owner records, and any private run still going.
 * Called on sign-out. Throws when the saved indexes could not be removed.
 */
export async function forgetPrivateIndexes(): Promise<void> {
  for (const run of runs.values()) {
    if (run.request.private && run.state === "running") run.cancel();
  }
  for (const [id, index] of unsaved) {
    if (index.private) unsaved.delete(id);
  }
  try {
    await deletePrivateIndexes();
  } finally {
    clearOwnerMap();
  }
}

/**
 * Removes one private index: its saved copy, its copy held in memory and its owner record. Used when the access check refuses an
 * index that was just built, so it is not left for anyone to open. Throws when the saved copy could not be removed.
 */
export async function forgetPrivateIndex(id: string): Promise<void> {
  unsaved.delete(id);
  const owners = { ...ownerMap() };
  delete owners[id];
  writeOwnerMap(owners);
  await deleteIndex(id);
}

/** Tests only: forget every run, memory index and owner record, and restore the default worker. */
export function resetIndexClientForTests(): void {
  for (const run of runs.values()) run.cancel();
  runs.clear();
  unsaved.clear();
  createWorker = defaultWorker;
  clearOwnerMap();
}
