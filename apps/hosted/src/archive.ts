// GET /api/private/archive?owner=&repo=&sha=: a private repo's source tarball at one commit, streamed to the signed-in user
// so the browser can index it. Nothing is stored: the gzip bytes go from GitHub's tarball to the response as they arrive.
// GET /api/private/archive?owner=&repo=&resolve=1[&ref=]: the commit a branch or tag names (default: the default branch),
// as JSON {sha, ref}. No tarball is fetched. The browser cannot resolve a private repo's ref itself (its token is httpOnly).
// The access check is the same as /api/private/source (requireAccess: the session, then GitHub's answer on the repo).
import { authConfigFromEnv, requireAccess, type Clock, type Env } from "./auth.js";
import {
  ArchiveLimitError,
  checkRef,
  InputError,
  NotFoundError,
  parseRepoInput,
  repoInfo,
  resolveSha,
  UpstreamError,
  type RepoRef,
} from "./github.js";
import { errorResponse, json, withCookies } from "./http.js";
import type { FetchLike } from "./storage.js";

/** Most compressed bytes one archive response streams. Past it the stream errors (the connection is cut). */
export const ARCHIVE_MAX_BYTES = 200 * 1024 * 1024;
/** The hosted repo-size cap default in KB; the same default and MAX_REPO_KB override the indexer uses. */
const DEFAULT_MAX_REPO_KB = 300_000;
const API = "https://api.github.com";
const USER_AGENT = "insight-indexer";
/** Hosts a GitHub tarball redirect may point to. The token is never sent to them (the redirect is fetched without it). */
const REDIRECT_HOSTS: ReadonlySet<string> = new Set(["codeload.github.com", "objects.githubusercontent.com"]);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export interface ArchiveDeps {
  env: Env;
  fetch: FetchLike;
  now: Clock;
  /** The compressed-byte cap of one response. Defaults to ARCHIVE_MAX_BYTES (injectable for tests). */
  maxBytes?: number;
}

/** MAX_REPO_KB as a non-negative integer, else the default (the same rule as the indexer's intEnv). */
function maxRepoKbOf(env: Env): number {
  const text = env.MAX_REPO_KB;
  const n = text === undefined || text.trim() === "" ? NaN : Number(text);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_REPO_KB;
}

/**
 * Passes the body through, counting compressed bytes. Past maxBytes the stream errors (the reader is cancelled, so the
 * upstream connection closes). A reader that goes away cancels the upstream body too.
 */
export function cappedStream(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          const err = new ArchiveLimitError(`archive is over ${maxBytes} bytes`);
          await reader.cancel(err).catch(() => undefined);
          controller.error(err);
          return;
        }
        controller.enqueue(value);
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Fetches the commit's tarball as the indexer does with a token (api.github.com/repos/<o>/<r>/tarball/<sha>). That answer is
 * a redirect to a signed download URL: it is followed by hand, once, and only to an allowed GitHub download host, and the
 * Authorization header is sent to api.github.com alone.
 */
async function fetchTarball(owner: string, repo: string, sha: string, token: string, fetchFn: FetchLike): Promise<Response> {
  const apiUrl = `${API}/repos/${owner}/${repo}/tarball/${sha}`;
  const first = await fetchFn(apiUrl, {
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT },
    redirect: "manual",
  });
  if (!REDIRECT_STATUSES.has(first.status)) return first;

  const location = first.headers.get("location");
  let next: URL | undefined;
  try {
    next = location === null ? undefined : new URL(location, apiUrl);
  } catch {
    next = undefined;
  }
  if (next === undefined || next.protocol !== "https:" || !REDIRECT_HOSTS.has(next.hostname)) {
    throw new UpstreamError(`GitHub sent a redirect to a host that is not allowed for ${owner}/${repo}`);
  }
  return fetchFn(next.href, { headers: { "User-Agent": USER_AGENT }, redirect: "manual" });
}

/**
 * resolve=1: the commit of `ref` (default: the repository's default branch), with the same access check as the download.
 * Answers {sha, ref}, never cached. Nothing is downloaded.
 */
async function handleResolve(request: Request, url: URL, parsed: RepoRef, deps: ArchiveDeps): Promise<Response> {
  let ref: string | undefined;
  if (url.searchParams.has("ref")) {
    try {
      ref = checkRef(url.searchParams.get("ref") ?? "");
    } catch {
      return errorResponse(400, "bad_request", "ref must be a branch or tag name");
    }
  }
  const session = await requireAccess(request, deps.env, deps.fetch, parsed.owner, parsed.repo, deps.now);
  if (session instanceof Response) return session;
  const withSession = (out: Response): Response => withCookies(out, session.setCookie);
  const name = `${parsed.owner}/${parsed.repo}`;
  const opts = { fetch: deps.fetch, token: session.token, allowPrivate: true };
  try {
    if (ref === undefined) ref = checkRef((await repoInfo(parsed.owner, parsed.repo, opts)).default_branch);
    const sha = await resolveSha(parsed.owner, parsed.repo, ref, opts);
    return withSession(json(200, { sha, ref }, "private, no-store"));
  } catch (err) {
    if (err instanceof NotFoundError) {
      return withSession(errorResponse(404, "not_found", `${name} or ref ${ref ?? "(default branch)"} was not found`));
    }
    if (err instanceof UpstreamError) return withSession(errorResponse(502, "upstream_error", err.message));
    if (err instanceof InputError) return withSession(errorResponse(502, "upstream_error", `GitHub named a bad default branch for ${name}`));
    throw err;
  }
}

/** GET /api/private/archive?owner=o&repo=r&sha=<40 hex>: the repo's tarball at the commit, streamed as application/gzip. */
export async function handleArchive(request: Request, deps: ArchiveDeps): Promise<Response> {
  if (request.method !== "GET") return errorResponse(405, "method_not_allowed", "use GET");
  if (!authConfigFromEnv(deps.env)) return errorResponse(404, "not_found", "sign-in is not configured");
  const url = new URL(request.url);
  const owner = url.searchParams.get("owner") ?? "";
  const repoParam = url.searchParams.get("repo") ?? "";
  let parsed;
  try {
    parsed = parseRepoInput(`${owner}/${repoParam}`);
  } catch {
    return errorResponse(400, "bad_request", "owner and repo must name a GitHub repository");
  }
  if (parsed.ref !== undefined) return errorResponse(400, "bad_request", "owner and repo must name a GitHub repository");
  if (url.searchParams.get("resolve") === "1") return handleResolve(request, url, parsed, deps);
  const sha = url.searchParams.get("sha") ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) return errorResponse(400, "bad_request", "sha must be a 40-character commit id");

  const session = await requireAccess(request, deps.env, deps.fetch, parsed.owner, parsed.repo, deps.now);
  if (session instanceof Response) return session;
  const withSession = (out: Response): Response => withCookies(out, session.setCookie);
  const name = `${parsed.owner}/${parsed.repo}`;

  let info;
  try {
    info = await repoInfo(parsed.owner, parsed.repo, { fetch: deps.fetch, token: session.token, allowPrivate: true });
  } catch (err) {
    if (err instanceof NotFoundError) return withSession(errorResponse(404, "not_found", `${name} was not found`));
    if (err instanceof UpstreamError) return withSession(errorResponse(502, "upstream_error", err.message));
    throw err;
  }
  const maxKb = maxRepoKbOf(deps.env);
  if (info.size > maxKb) {
    return withSession(errorResponse(413, "too_large", `${name} is ${info.size} KB; the hosted limit is ${maxKb} KB`));
  }

  let res: Response;
  try {
    res = await fetchTarball(parsed.owner, parsed.repo, sha, session.token, deps.fetch);
  } catch (err) {
    if (err instanceof UpstreamError) return withSession(errorResponse(502, "upstream_error", err.message));
    throw err;
  }
  if (res.status === 404) return withSession(errorResponse(404, "not_found", `${name} at ${sha} was not found`));
  if (!res.ok || res.body === null) {
    return withSession(errorResponse(502, "upstream_error", `GitHub answered ${res.status} for ${name} at ${sha}`));
  }

  const body = cappedStream(res.body, deps.maxBytes ?? ARCHIVE_MAX_BYTES);
  return withSession(
    new Response(body, {
      status: 200,
      headers: { "content-type": "application/gzip", "cache-control": "private, no-store" },
    }),
  );
}
