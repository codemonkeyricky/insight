// Shared types for the source layer: what a browser needs to get one repository's files into memory.

/** One file of the repository. `bytes` is null when the file is listed but not read (binary by extension). */
export interface SourceFile {
  path: string;
  size: number;
  bytes: Uint8Array | null;
}

/** A path that was left out, and why. */
export interface SkippedEntry {
  path: string;
  reason: string;
}

/** A repository at one commit, as the browser indexer reads it. */
export interface RepoSource {
  owner: string;
  repo: string;
  sha: string;
  ref?: string;
  private: boolean;
  files: SourceFile[];
  skipped: SkippedEntry[];
}

export type SourceErrorCode =
  | "bad_request"
  | "not_found"
  | "rate_limited"
  | "too_large"
  | "truncated"
  | "signed_out"
  | "forbidden"
  | "upstream"
  | "network"
  | "aborted";

/** A failed source read. `code` says what kind of failure; `retryAfter` is whole seconds to wait from the error, when GitHub gives a reset time or a retry-after. */
export class SourceError extends Error {
  readonly code: SourceErrorCode;
  readonly retryAfter?: number;

  constructor(code: SourceErrorCode, message: string, retryAfter?: number) {
    super(message);
    this.name = "SourceError";
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** The caps on one repository. Defaults match the hosted indexer (HOSTED_LIMITS in apps/hosted/src/indexer.ts). */
export interface SourceLimits {
  /** Most regular files. Over this the read fails with too_large. */
  maxFiles: number;
  /** A file larger than this is skipped (not listed as a file). */
  maxFileBytes: number;
  /** Most bytes, summed over the listed files. Over this the read fails with too_large. */
  maxTotalBytes: number;
}

export const DEFAULT_LIMITS: Readonly<SourceLimits> = {
  maxFiles: 10_000,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
};

/** Merges overrides into DEFAULT_LIMITS. */
export function resolveLimits(partial?: Partial<SourceLimits>): SourceLimits {
  return { ...DEFAULT_LIMITS, ...partial };
}

export type SourcePhase = "resolve" | "list" | "download" | "unpack";

export interface SourceProgress {
  phase: SourcePhase;
  done: number;
  total?: number;
  bytes: number;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Waits `ms` milliseconds, or rejects with an aborted SourceError when the signal fires. Injectable for tests. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** What one read needs to send requests: the fetch, the sleep between retries, and the abort signal. */
export interface HttpContextLike {
  fetch: FetchLike;
  sleep: Sleep;
  signal?: AbortSignal;
}

export interface SourceOptions {
  /** The fetch to use. Defaults to the global fetch. */
  fetch?: FetchLike;
  /** Aborts every request the read makes. */
  signal?: AbortSignal;
  /** Receives progress events. A callback that throws is ignored. */
  onProgress?: (progress: SourceProgress) => void;
  /** Overrides for DEFAULT_LIMITS. */
  limits?: Partial<SourceLimits>;
  /** Waits between retries. Defaults to a timer. */
  sleep?: Sleep;
}

export interface PublicRepoOptions extends SourceOptions {
  owner: string;
  repo: string;
  /** A branch, tag or sha. Defaults to the repository's default branch. */
  ref?: string;
}

export interface PrivateRepoOptions extends SourceOptions {
  owner: string;
  repo: string;
  /** The commit to read: the sha the signed-in page resolved. */
  sha: string;
  ref?: string;
  /** Base URL of the same-origin archive route. Defaults to the location of the page or worker. */
  origin?: string;
}
