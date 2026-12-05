// Message types between the page and the indexing Web Worker. Types only: no runtime code, no node or indexer imports,
// so the page can import this file as "@insight/browser-indexer/protocol" without pulling in the indexer.

/** The page asks the worker to index one GitHub repository. */
export interface IndexRequest {
  type: "index";
  /** Caller-chosen id. Every worker message for this run carries it back. */
  id: string;
  owner: string;
  repo: string;
  /** Branch, tag or ref name. Optional. */
  ref?: string;
  /** Commit SHA. Required for private repositories. */
  sha?: string;
  /** True when the repository needs the visitor's token (fetchPrivateRepo). */
  private: boolean;
  /** The project's display name. Defaults to the repo name in the worker. */
  name?: string;
  /** The GitHub URL to show as the project's source. */
  url?: string;
}

/** The page asks the worker to stop a run. */
export interface CancelRequest {
  type: "cancel";
  id: string;
}

export type PageToWorker = IndexRequest | CancelRequest;

/** A phase of a run: "fetch" while the repository is downloaded, then the indexing phases. */
export interface ProgressMessage {
  type: "progress";
  id: string;
  phase: string;
  done?: number;
  total?: number;
  bytes?: number;
}

/** The export's files: relative path to JSON text, exactly as exportProject returns them. */
export interface DoneMessage {
  type: "done";
  id: string;
  owner: string;
  repo: string;
  sha: string;
  ref?: string;
  private: boolean;
  files: Record<string, string>;
  meta: {
    capturedAt: string;
    commit: string;
    nodes: number;
    edges: number;
    files: number;
  };
}

/** A failed run. `code` is a stable machine-readable value; `retryAfter` is whole seconds to wait from when the error was raised, when the source asked for a wait (not a clock time). */
export interface ErrorMessage {
  type: "error";
  id: string;
  code: string;
  message: string;
  retryAfter?: number;
}

export type WorkerToPage = ProgressMessage | DoneMessage | ErrorMessage;
