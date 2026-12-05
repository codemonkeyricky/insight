import { fetchPublicRepo, fetchPrivateRepo } from "./source/index.js";
// The indexing Web Worker's message handler. The page sends an IndexRequest; the handler fetches the repository through
// the two fetch functions it is given, runs indexFiles, and posts progress and then done or error. The fetch functions
// come from the source module (src/source); until that is wired, installIndexWorker takes them as parameters, so this
// file has no stand-in for them.
import { ExportError, type ExportResult } from "@insight/export";
import { indexFiles } from "./indexFiles.js";
import type { DoneMessage, ErrorMessage, IndexRequest, PageToWorker, WorkerToPage } from "./protocol.js";

/** A file of a fetched repository. Same shape as the source module's SourceFile. */
export interface SourceFileLike {
  path: string;
  size: number;
  bytes: Uint8Array | null;
}

/** A fetched repository. Same shape as the source module's RepoSource. */
export interface RepoSourceLike {
  owner: string;
  repo: string;
  sha: string;
  ref?: string;
  private: boolean;
  files: SourceFileLike[];
  skipped: unknown;
}

/** Progress from a fetch. Same shape as the source module's onProgress argument. */
export interface FetchProgressLike {
  phase: string;
  done: number;
  total?: number;
  bytes: number;
}

export interface PublicFetchArgs {
  owner: string;
  repo: string;
  ref?: string;
  signal?: AbortSignal;
  onProgress?: (p: FetchProgressLike) => void;
}

export interface PrivateFetchArgs extends PublicFetchArgs {
  sha: string;
}

/** The two fetch functions the handler needs. Supplied by the source module. */
export interface WorkerDeps {
  fetchPublicRepo: (args: PublicFetchArgs) => Promise<RepoSourceLike>;
  fetchPrivateRepo: (args: PrivateFetchArgs) => Promise<RepoSourceLike>;
}

/** The part of a DedicatedWorkerGlobalScope the handler uses. */
export interface WorkerScope {
  postMessage(message: WorkerToPage): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

/** A failure the handler reports as an error message: its code, and the wait the source asked for. */
function errorMessage(id: string, err: unknown): ErrorMessage {
  if (err instanceof ExportError) return { type: "error", id, code: err.code, message: err.message };
  if (err instanceof Error && err.name === "AbortError") return { type: "error", id, code: "cancelled", message: "cancelled" };
  if (typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string") {
    const source = err as { code: string; message?: unknown; retryAfter?: unknown };
    const out: ErrorMessage = { type: "error", id, code: source.code, message: String(source.message ?? source.code) };
    if (typeof source.retryAfter === "number") out.retryAfter = source.retryAfter;
    return out;
  }
  return { type: "error", id, code: "index_failed", message: err instanceof Error ? err.message : "indexing failed" };
}

/** Runs one index request and posts its messages. Never throws: every failure is posted as an error message. */
export async function runIndexRequest(req: IndexRequest, deps: WorkerDeps, signal: AbortSignal, post: (m: WorkerToPage) => void): Promise<void> {
  const id = req.id;
  try {
    post({ type: "progress", id, phase: "fetch" });
    const onProgress = (p: FetchProgressLike) => post({ type: "progress", id, phase: p.phase, done: p.done, total: p.total, bytes: p.bytes });
    const source: RepoSourceLike = req.private
      ? await deps.fetchPrivateRepo({ owner: req.owner, repo: req.repo, sha: req.sha ?? "", ref: req.ref, signal, onProgress })
      : await deps.fetchPublicRepo({ owner: req.owner, repo: req.repo, ref: req.ref, signal, onProgress });
    if (signal.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
    const result: ExportResult = await indexFiles({
      files: source.files,
      name: req.name ?? req.repo,
      commit: source.sha,
      url: req.url,
      onPhase: (p) => post({ type: "progress", id, phase: p.phase, done: p.done, total: p.total }),
    });
    const done: DoneMessage = {
      type: "done",
      id,
      owner: source.owner,
      repo: source.repo,
      sha: source.sha,
      ref: source.ref,
      private: source.private,
      files: Object.fromEntries(result.files),
      meta: result.meta,
    };
    post(done);
  } catch (err) {
    post(errorMessage(id, err));
  }
}

/**
 * Installs the message handler on a worker scope. A cancel message aborts the run with that id; a run that is
 * still in flight with the same id is rejected as a duplicate.
 */
export function installIndexWorker(scope: WorkerScope, deps: WorkerDeps = sourceDeps): void {
  const runs = new Map<string, AbortController>();
  scope.addEventListener("message", (event) => {
    const msg = event.data as PageToWorker;
    if (msg.type === "cancel") {
      runs.get(msg.id)?.abort();
      return;
    }
    if (msg.type !== "index") return;
    if (runs.has(msg.id)) {
      scope.postMessage({ type: "error", id: msg.id, code: "duplicate", message: "a run with this id is already in progress" });
      return;
    }
    const controller = new AbortController();
    runs.set(msg.id, controller);
    void runIndexRequest(msg, deps, controller.signal, (m) => scope.postMessage(m)).finally(() => runs.delete(msg.id));
  });
}

/** The worker's real fetch functions: the repository layer in src/source. Tests pass their own WorkerDeps instead. */
export const sourceDeps: WorkerDeps = {
  fetchPublicRepo: (args) => fetchPublicRepo(args),
  fetchPrivateRepo: (args) => fetchPrivateRepo(args),
};
