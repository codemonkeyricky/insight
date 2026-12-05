// Public repositories. Three GitHub REST calls (the repo for its default branch, the ref's commit, the recursive tree),
// then the text files from raw.githubusercontent.com with bounded concurrency. Caps are checked from the tree before any
// download. Binary files are listed with bytes null.
import { isBinaryPath, skipReason } from "./filter.js";
import { checkNames, checkRef } from "./input.js";
import { forEachConcurrent, httpContext, makeReporter, readRetrying } from "./http.js";
import {
  resolveLimits,
  SourceError,
  type HttpContextLike,
  type PublicRepoOptions,
  type RepoSource,
  type SkippedEntry,
  type SourceFile,
  type SourceLimits,
} from "./types.js";

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
/** Downloads in flight at once. */
export const DOWNLOAD_CONCURRENCY = 12;
const SHA = /^[0-9a-f]{40}$/;
const JSON_HEADERS: Record<string, string> = { Accept: "application/vnd.github+json" };

interface RepoInfoBody {
  default_branch?: unknown;
  private?: unknown;
}

interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  size?: number;
}

interface TreeBody {
  truncated?: unknown;
  tree?: unknown;
}

/** The raw URL of one file, each path segment encoded. */
export function rawFileUrl(owner: string, repo: string, sha: string, path: string): string {
  return `${RAW}/${owner}/${repo}/${sha}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

async function resolveCommit(owner: string, repo: string, ref: string, ctx: HttpContextLike): Promise<string> {
  const encoded = ref.split("/").map(encodeURIComponent).join("/");
  const body = await readRetrying<{ sha?: unknown }>(`${API}/repos/${owner}/${repo}/commits/${encoded}`, JSON_HEADERS, ctx, (res) =>
    res.json(),
  );
  if (typeof body.sha !== "string" || !SHA.test(body.sha)) throw new SourceError("upstream", `no commit for ${ref}`);
  return body.sha;
}

/**
 * Which tree entries are read: regular files only, outside the skipped folders, at most maxFileBytes each. Throws
 * too_large when the kept files pass the file count or the byte total, before anything is downloaded.
 */
export function planFiles(entries: readonly TreeEntry[], limits: SourceLimits): { files: SourceFile[]; skipped: SkippedEntry[] } {
  const files: SourceFile[] = [];
  const skipped: SkippedEntry[] = [];
  let total = 0;
  for (const entry of entries) {
    const path = entry.path;
    if (entry.type === "tree") continue;
    if (entry.type === "commit") {
      skipped.push({ path, reason: "submodule" });
      continue;
    }
    if (entry.type !== "blob") {
      skipped.push({ path, reason: "not a regular file" });
      continue;
    }
    if (entry.mode === "120000") {
      skipped.push({ path, reason: "symlink" });
      continue;
    }
    const reason = skipReason(path);
    if (reason !== undefined) {
      skipped.push({ path, reason });
      continue;
    }
    if (typeof entry.size !== "number") throw new SourceError("upstream", `GitHub gave no size for ${path}`);
    if (entry.size > limits.maxFileBytes) {
      skipped.push({ path, reason: `over ${limits.maxFileBytes} bytes` });
      continue;
    }
    files.push({ path, size: entry.size, bytes: null });
    total += entry.size;
  }
  if (files.length > limits.maxFiles) throw new SourceError("too_large", `repository has more than ${limits.maxFiles} files`);
  if (total > limits.maxTotalBytes) throw new SourceError("too_large", `repository is over ${limits.maxTotalBytes} bytes of source`);
  return { files, skipped };
}

/** Reads a public repository at its ref (default: the default branch). */
export async function fetchPublicRepo(opts: PublicRepoOptions): Promise<RepoSource> {
  const { owner, repo } = checkNames(opts.owner, opts.repo);
  const ref = opts.ref === undefined ? undefined : checkRef(opts.ref);
  const limits = resolveLimits(opts.limits);
  const ctx = httpContext(opts);
  const emit = makeReporter(opts.onProgress);
  const name = `${owner}/${repo}`;

  emit({ phase: "resolve", done: 0, total: 2, bytes: 0 });
  const info = await readRetrying<RepoInfoBody>(`${API}/repos/${owner}/${repo}`, JSON_HEADERS, ctx, (res) => res.json());
  if (info.private === true) throw new SourceError("not_found", `${name} is private; read it with fetchPrivateRepo`);
  if (typeof info.default_branch !== "string") throw new SourceError("upstream", `GitHub gave no default branch for ${name}`);
  emit({ phase: "resolve", done: 1, total: 2, bytes: 0 });

  const sha = await resolveCommit(owner, repo, ref ?? info.default_branch, ctx);
  emit({ phase: "resolve", done: 2, total: 2, bytes: 0 });

  emit({ phase: "list", done: 0, total: 1, bytes: 0 });
  const tree = await readRetrying<TreeBody>(`${API}/repos/${owner}/${repo}/git/trees/${sha}?recursive=1`, JSON_HEADERS, ctx, (res) =>
    res.json(),
  );
  if (tree.truncated === true) throw new SourceError("truncated", `the file tree of ${name} is too large to list`);
  if (!Array.isArray(tree.tree)) throw new SourceError("upstream", `GitHub gave no file tree for ${name}`);
  const { files, skipped } = planFiles(tree.tree as TreeEntry[], limits);
  emit({ phase: "list", done: 1, total: 1, bytes: 0 });

  await downloadText(owner, repo, sha, files, ctx, emit);
  return { owner, repo, sha, ref, private: false, files, skipped };
}

/** Downloads every text file into its `bytes`. Binary files (by extension) are not requested. */
async function downloadText(
  owner: string,
  repo: string,
  sha: string,
  files: SourceFile[],
  ctx: HttpContextLike,
  emit: (progress: { phase: "download"; done: number; total: number; bytes: number }) => void,
): Promise<void> {
  const indexes: number[] = [];
  files.forEach((file, i) => {
    if (!isBinaryPath(file.path)) indexes.push(i);
  });
  let done = 0;
  let bytes = 0;
  emit({ phase: "download", done, total: indexes.length, bytes });
  await forEachConcurrent(indexes, DOWNLOAD_CONCURRENCY, ctx.signal, async (i, signal) => {
    const file = files[i];
    if (file === undefined) return;
    const data = await readRetrying<Uint8Array>(
      rawFileUrl(owner, repo, sha, file.path),
      undefined,
      { ...ctx, signal },
      async (res) => new Uint8Array(await res.arrayBuffer()),
    );
    file.bytes = data;
    done += 1;
    bytes += data.byteLength;
    emit({ phase: "download", done, total: indexes.length, bytes });
  });
}
