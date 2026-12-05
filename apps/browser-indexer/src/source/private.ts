// Private repositories. The page's same-origin archive route (GET /api/private/archive, see apps/hosted/src/archive.ts)
// streams the commit's tarball as gzip. The body is decompressed and read as tar in one pass, and the caps are checked as
// each entry arrives, so the archive is never held whole.
import { isBinaryPath, normalizeTarPath, skipReason, stripTopFolder, unsafeReason } from "./filter.js";
import { checkNames, checkRef } from "./input.js";
import { abortedError, httpContext, isAbortError, makeReporter, throwIfAborted } from "./http.js";
import { ByteReader, walkTar } from "./tar.js";
import {
  resolveLimits,
  SourceError,
  type PrivateRepoOptions,
  type RepoSource,
  type SkippedEntry,
  type SourceFile,
} from "./types.js";

const SHA = /^[0-9a-f]{40}$/;

/** The archive URL: relative to `origin` when given, else to the page or worker location. */
export function archiveUrl(owner: string, repo: string, sha: string, origin?: string): string {
  const path = `/api/private/archive?${new URLSearchParams({ owner, repo, sha }).toString()}`;
  const base = origin ?? (globalThis as { location?: { href?: string } }).location?.href;
  return base === undefined ? path : new URL(path, base).href;
}

/** Maps a failed archive response (the status, and the route's JSON error when it has one). */
async function archiveError(res: Response): Promise<SourceError> {
  const body: unknown = await res.json().catch(() => undefined);
  const message =
    typeof body === "object" && body !== null && typeof (body as { error?: { message?: unknown } }).error?.message === "string"
      ? (body as { error: { message: string } }).error.message
      : `the archive request answered ${res.status}`;
  switch (res.status) {
    case 401:
      return new SourceError("signed_out", message);
    case 403:
      return new SourceError("forbidden", message);
    case 404:
      return new SourceError("not_found", message);
    case 413:
      return new SourceError("too_large", message);
    default:
      return new SourceError("upstream", message);
  }
}

/**
 * Wraps the response body so a read failure is recorded. The decompressor's own error for a cut-off body does not say
 * whether the network or the archive failed, so the cause is kept here.
 */
function guardBody(body: ReadableStream<Uint8Array<ArrayBuffer>>): {
  stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  networkError: () => { value: unknown } | undefined;
} {
  const raw = body.getReader();
  let failure: { value: unknown } | undefined;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        try {
          const { done, value } = await raw.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (value) {
          failure = { value };
          controller.error(value);
        }
      },
      async cancel(reason) {
        await raw.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, networkError: () => failure };
}

function codeOf(value: unknown): unknown {
  return typeof value === "object" && value !== null ? (value as { code?: unknown }).code : undefined;
}

/** Maps a failure during the read to a SourceError: the network cause first, then the caps, then a corrupt archive. */
function toSourceError(err: unknown, signal: AbortSignal | undefined, network: { value: unknown } | undefined): SourceError {
  if (err instanceof SourceError) return err;
  if (network !== undefined) {
    if (isAbortError(network.value, signal)) return abortedError();
    if (codeOf(network.value) === "too_large") return new SourceError("too_large", "the archive is over the size limit");
    return new SourceError("network", "the archive download was cut off");
  }
  if (isAbortError(err, signal)) return abortedError();
  return new SourceError("upstream", "the archive is corrupt or truncated");
}

/**
 * Reads a private repository at one commit through the same-origin archive route. Symlinks, hardlinks and special files are
 * skipped; the top folder is stripped; unsafe paths are skipped; caps are enforced as entries stream in.
 */
export async function fetchPrivateRepo(opts: PrivateRepoOptions): Promise<RepoSource> {
  const { owner, repo } = checkNames(opts.owner, opts.repo);
  if (!SHA.test(opts.sha)) throw new SourceError("bad_request", "sha must be a 40-character commit id");
  const ref = opts.ref === undefined ? undefined : checkRef(opts.ref);
  const limits = resolveLimits(opts.limits);
  const ctx = httpContext(opts);
  const emit = makeReporter(opts.onProgress);

  throwIfAborted(ctx.signal);
  let res: Response;
  try {
    res = await ctx.fetch(archiveUrl(owner, repo, opts.sha, opts.origin), { credentials: "same-origin", signal: ctx.signal });
  } catch (err) {
    if (isAbortError(err, ctx.signal)) throw abortedError();
    throw new SourceError("network", "the archive request failed");
  }
  if (!res.ok) throw await archiveError(res);
  if (res.body === null) throw new SourceError("upstream", "the archive response had no body");

  const guard = guardBody(res.body);
  const reader = new ByteReader(guard.stream.pipeThrough(new DecompressionStream("gzip")));
  const files: SourceFile[] = [];
  const skipped: SkippedEntry[] = [];
  let count = 0;
  let total = 0;
  let unpacked = 0;

  try {
    await walkTar(reader, async (entry, body) => {
      const raw = entry.path;
      if (entry.type === "5" || raw.endsWith("/")) return;
      if (entry.type === "2") {
        skipped.push({ path: raw, reason: "symlink" });
        return;
      }
      if (entry.type === "1") {
        skipped.push({ path: raw, reason: "hardlink" });
        return;
      }
      if (entry.type !== "0" && entry.type !== "7") {
        skipped.push({ path: raw, reason: "not a regular file" });
        return;
      }
      const path = normalizeTarPath(raw);
      const unsafe = unsafeReason(path);
      if (unsafe !== undefined) {
        skipped.push({ path: raw, reason: unsafe });
        return;
      }
      const rel = stripTopFolder(path);
      if (rel === undefined || rel === "") {
        skipped.push({ path: raw, reason: "outside the top folder" });
        return;
      }
      const reason = skipReason(rel);
      if (reason !== undefined) {
        skipped.push({ path: rel, reason });
        return;
      }
      if (entry.size > limits.maxFileBytes) {
        skipped.push({ path: rel, reason: `over ${limits.maxFileBytes} bytes` });
        return;
      }
      if (count + 1 > limits.maxFiles) throw new SourceError("too_large", `repository has more than ${limits.maxFiles} files`);
      if (total + entry.size > limits.maxTotalBytes) {
        throw new SourceError("too_large", `repository is over ${limits.maxTotalBytes} bytes of source`);
      }
      count += 1;
      total += entry.size;
      if (isBinaryPath(rel)) {
        files.push({ path: rel, size: entry.size, bytes: null });
        return;
      }
      const data = await body.readAll();
      unpacked += data.byteLength;
      files.push({ path: rel, size: entry.size, bytes: data });
      emit({ phase: "unpack", done: files.length, bytes: unpacked });
    });
  } catch (err) {
    await reader.close();
    throw toSourceError(err, ctx.signal, guard.networkError());
  }
  return { owner, repo, sha: opts.sha, ref, private: true, files, skipped };
}
