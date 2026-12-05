// Requests with retries: 429, 5xx and network errors are retried with backoff (honouring retry-after), and every
// failure maps to a SourceError code. Waits go through the injected sleep, so tests run without timers.
import { SourceError, type FetchLike, type HttpContextLike, type Sleep, type SourceOptions, type SourceProgress } from "./types.js";

/** One request plus its retries: the first try and three more. */
export const MAX_ATTEMPTS = 4;
const BASE_BACKOFF_MS = 500;
/** A retry-after or reset wait longer than this fails the read instead of blocking the worker. */
const MAX_WAIT_MS = 60_000;

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

export const defaultSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export function abortedError(): SourceError {
  return new SourceError("aborted", "the read was aborted");
}

/** True when the error is an abort: an AbortError, or any error once the signal has fired. */
export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortedError();
}

/** The request context of one read: the fetch, the signal and the sleep. */
export function httpContext(opts: SourceOptions): HttpContextLike {
  return { fetch: opts.fetch ?? defaultFetch, sleep: opts.sleep ?? defaultSleep, signal: opts.signal };
}

/** Calls the progress callback; a callback that throws does not fail the read. */
export function makeReporter(onProgress?: (progress: SourceProgress) => void): (progress: SourceProgress) => void {
  return (progress) => {
    if (onProgress === undefined) return;
    try {
      onProgress(progress);
    } catch {
      // progress reporting is best effort
    }
  };
}

export function backoffMs(attempt: number): number {
  return BASE_BACKOFF_MS * 2 ** (attempt - 1);
}

/** A retry-after value (seconds, or an HTTP date) as seconds to wait, or undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const when = Date.parse(value);
  if (Number.isNaN(when)) return undefined;
  return Math.max(0, (when - nowMs) / 1000);
}

/**
 * The rate-limit error for a response. `retryAfter` is whole seconds to wait from `nowMs` (the same meaning as every
 * other retryAfter in the worker protocol): x-ratelimit-reset minus now, rounded up and never negative; otherwise the
 * retry-after wait, rounded up; undefined when GitHub gave neither.
 */
export function rateLimitedError(res: Response, nowMs: number): SourceError {
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  let retryAfter: number | undefined;
  if (Number.isFinite(reset) && reset > 0) {
    retryAfter = Math.max(0, Math.ceil(reset - nowMs / 1000));
  } else {
    const wait = parseRetryAfter(res.headers.get("retry-after"), nowMs);
    if (wait !== undefined) retryAfter = Math.ceil(wait);
  }
  return new SourceError("rate_limited", "GitHub's rate limit is reached; try again later", retryAfter);
}

/** Drops a response body nobody will read. */
export async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // already closed
  }
}

/** The error for a response that is not ok (after the retries that apply). */
export function statusError(res: Response, what: string): SourceError {
  void discard(res);
  const status = res.status;
  if (status === 404 || status === 422) return new SourceError("not_found", `${what} was not found`);
  if (status === 403) return new SourceError("forbidden", `GitHub refused ${what} (403)`);
  return new SourceError("upstream", `GitHub answered ${status} for ${what}`);
}

/**
 * Sends a GET. Retries 429, 5xx and network errors (up to MAX_ATTEMPTS, with retry-after or backoff). A 403 or 429 that
 * says the rate limit is used up is rate_limited at once. Other responses, including 404, are returned for the caller.
 */
export async function getRetrying(url: string, headers: Record<string, string> | undefined, ctx: HttpContextLike): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(ctx.signal);
    let res: Response;
    try {
      res = await ctx.fetch(url, { headers, signal: ctx.signal });
    } catch (err) {
      if (isAbortError(err, ctx.signal)) throw abortedError();
      if (attempt >= MAX_ATTEMPTS) throw new SourceError("network", `network error reading ${url}`);
      await ctx.sleep(backoffMs(attempt), ctx.signal);
      continue;
    }
    const nowMs = Date.now();
    if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
      await discard(res);
      throw rateLimitedError(res, nowMs);
    }
    if (res.status !== 429 && res.status < 500) return res;

    const retryAfter = parseRetryAfter(res.headers.get("retry-after"), nowMs);
    const waitMs = retryAfter !== undefined ? retryAfter * 1000 : backoffMs(attempt);
    await discard(res);
    if (attempt >= MAX_ATTEMPTS || waitMs > MAX_WAIT_MS) {
      if (res.status === 429) throw rateLimitedError(res, nowMs);
      throw new SourceError("upstream", `GitHub answered ${res.status} for ${url}`);
    }
    await ctx.sleep(waitMs, ctx.signal);
  }
}

/**
 * GETs a URL and reads its body with `read`. A body cut off mid-read is retried like a network error. A response that is
 * not ok is mapped by statusError and not retried.
 */
export async function readRetrying<T>(
  url: string,
  headers: Record<string, string> | undefined,
  ctx: HttpContextLike,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await getRetrying(url, headers, ctx);
    if (!res.ok) throw statusError(res, url);
    try {
      return await read(res);
    } catch (err) {
      if (isAbortError(err, ctx.signal)) throw abortedError();
      if (attempt >= MAX_ATTEMPTS) throw new SourceError("network", `the response for ${url} was cut off`);
      await ctx.sleep(backoffMs(attempt), ctx.signal);
    }
  }
}

/**
 * Runs `work` over `items` with at most `limit` in flight. The first failure stops the rest (their signal aborts) and is
 * the error thrown. An abort of `signal` also stops the run.
 */
export async function forEachConcurrent<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  work: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const ctl = new AbortController();
  const onOuterAbort = (): void => ctl.abort();
  if (signal?.aborted === true) ctl.abort();
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const item = items[next] as T;
      next += 1;
      try {
        await work(item, ctl.signal);
      } catch (error) {
        if (failure === undefined) failure = { error };
        ctl.abort();
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  } finally {
    signal?.removeEventListener("abort", onOuterAbort);
  }
  if (failure !== undefined) throw failure.error;
  if (signal?.aborted === true) throw abortedError();
}
