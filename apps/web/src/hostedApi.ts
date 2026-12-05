// The hosted build's api. Each indexed commit is a project whose id is gh~<owner>~<repo>~<sha> (public) or
// ghp~<owner>~<repo>~<sha> (private). An index is built in the visitor's browser (a Web Worker, see indexClient.ts) and kept
// in IndexedDB (indexStore.ts); its files are read from there. Nothing is read from the storage service, and indexing never
// asks the server. The server is asked only who is signed in, whether the signed-in user may read a private repository (an
// access probe: GET /api/private/source for one source file the saved index lists; 200 grants, 404 is no access, 401 is not
// signed in, and the probe's body is never used), which repositories they can see, and a private repository's source.
import type { Project } from "./api";
import { ApiError } from "./apiError";
import { isRepoName, parseRepoInput } from "./hostedRepo";
import { SAVED_PREFIX, makeStaticApi, setSavedFileReader } from "./staticApi";
import {
  forgetPrivateIndex,
  forgetPrivateIndexes,
  IndexRunError,
  latestRun,
  privateOwnerOf,
  startIndexRun,
  unsavedIndex,
  type IndexedRun,
  type IndexRun,
  type IndexRunRequest,
} from "./indexClient";
import { listSavedIndexes, readIndexFile, readSavedIndex, type SavedIndex } from "./indexStore";

export interface HostedRef {
  owner: string;
  repo: string;
  sha: string;
  /** True for a private repository: its project id is ghp~…, and its files are read for the signed-in user only. */
  private?: boolean;
}

/** A parsed project id: always says whether the repository is private. */
export type ParsedRef = HostedRef & { private: boolean };

/** The status of one run, as the pages show it. */
export interface IndexStatus {
  repo: string;
  sha: string;
  ref?: string;
  state: "running" | "done" | "failed";
  phase?: string;
  done?: number;
  total?: number;
  error?: { code: string; message: string };
  startedAt?: string;
  updatedAt?: string;
}

/** The newest finished index of a repository. */
export interface LatestIndex {
  repo: string;
  sha: string;
  ref?: string;
  indexedAt: string;
  nodes: number;
  files: number;
}

/** refs/<ref>.json: where a branch pointed when it was last indexed. */
export interface RefPointer {
  ref: string;
  sha: string;
  indexedAt: string;
}

/** One entry of the list of saved indexes. */
export interface RecentIndex {
  repo: string;
  sha: string;
  indexedAt: string;
  nodes: number;
  files: number;
  /** True for a private repository's index. Only listed to the account that saved it. */
  private?: boolean;
}

/** The reply of a finished index request (requestIndex). */
export interface IndexReply {
  state: "running" | "done" | "failed";
  repo: string;
  sha: string;
  /** The ref the run is for (the default branch's name when the request named none). */
  ref?: string;
  /** Always false now: a run always reads the branch from GitHub, so nothing is known to be up to date before it does. */
  upToDate?: boolean;
  /** "private" when the repository is private: the index is then a ghp~ project. */
  visibility?: "public" | "private";
  error?: { code: string; message: string };
}

/** GET /api/auth/me. `enabled` is false when sign-in is not configured on the server (or the request failed). */
export interface AuthState {
  enabled: boolean;
  signedIn: boolean;
  login?: string;
  avatarUrl?: string;
  installUrl?: string;
}

/** One repository the Insight app can see for the signed-in user. */
export interface PrivateRepo {
  /** "owner/repo", lowercased. */
  repo: string;
  private: boolean;
  defaultBranch?: string;
}

/** GET /api/private/repos. */
export interface PrivateRepos {
  repos: PrivateRepo[];
  installUrl?: string;
}

const SHA = /^[0-9a-f]{40}$/;

/** The message of a private read the visitor is not signed in for. */
export const SIGN_IN_PRIVATE = "Sign in with GitHub to view this private repository";
/** The message of a private read the visitor has no access to on GitHub. */
export const NO_ACCESS = "You don't have access to this repository";
/** The message of a private index the signed-in account did not save. */
export const OTHER_ACCOUNT = "This private index was saved by another account. Sign in as that account to view it";

/** The project id of an indexed commit. Owner and repo never contain "~", so the id splits back exactly. */
export function projectIdOf(ref: HostedRef): string {
  return `${ref.private ? "ghp" : "gh"}~${ref.owner}~${ref.repo}~${ref.sha}`;
}

/** The commit a project id names (gh~ public, ghp~ private), or undefined when the id is not a hosted one. */
export function parseProjectId(id: string): ParsedRef | undefined {
  const parts = id.split("~");
  if (parts.length !== 4 || (parts[0] !== "gh" && parts[0] !== "ghp")) return undefined;
  const [kind, owner, repo, sha] = parts as [string, string, string, string];
  if (!isRepoName(owner, repo) || !SHA.test(sha)) return undefined;
  return { owner, repo, sha, private: kind === "ghp" };
}

/** The origin of the hosted server's auth and private routes, without a trailing slash: VITE_API_BASE, or "" (same origin). */
export function apiBase(): string {
  return (import.meta.env.VITE_API_BASE ?? "").replace(/\/+$/, "");
}

/**
 * The storage root with a trailing slash: VITE_STORAGE_BASE, or "/storage/". Nothing reads from it any more; it remains so the
 * pages that still pass it compile.
 */
export function storageRoot(): string {
  const configured = import.meta.env.VITE_STORAGE_BASE || "/storage/";
  return configured.endsWith("/") ? configured : `${configured}/`;
}

/** A successful access check is trusted for this long, per account and project. A failure is never cached. */
const ACCESS_TTL_MS = 60 * 60 * 1000;

/** How many of a saved index's files are probed: the first, and at most two more when GitHub answers 404 for it. */
const PROBE_TRIES = 3;

/** The access check's cache, per account and project: the time until which a success is trusted. */
const accessChecked = new Map<string, number>();
const accessInFlight = new Map<string, Promise<void>>();
/** Bumped by clearAccessChecks, so a check started before sign-out cannot cache a success after it. */
let accessEpoch = 0;

/** Forgets every access check, cached or in flight. Called on sign-out, so no earlier confirmation outlives the session. */
export function clearAccessChecks(): void {
  accessEpoch += 1;
  accessChecked.clear();
  accessInFlight.clear();
}

/** The same rule the server applies to ?path= (apps/hosted sourcePathError): relative, with no empty, "." or ".." segment. */
function usableSourcePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || /[\0\\]/.test(path)) return false;
  return !path.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

/**
 * The source files a saved index lists (its files.json), usable paths only, sorted so the probe is the same on every visit.
 * Empty when the index lists none.
 */
async function probePaths(id: string): Promise<string[]> {
  const text = await savedFile(id, "files.json");
  if (text === undefined) return [];
  let entries: unknown;
  try {
    entries = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const paths = new Set<string>();
  for (const entry of entries as unknown[]) {
    const path = (entry as { path?: unknown } | null)?.path;
    if (typeof path === "string" && usableSourcePath(path)) paths.add(path);
  }
  return [...paths].sort();
}

/**
 * The access probe: GET /api/private/source for one of the index's files, with the signed-in user's access. 200 grants it (the
 * body is not read); 401 is not signed in; 404 is no access, so the next file is tried, up to PROBE_TRIES; any other
 * non-OK answer, and no usable file at all, is a refusal.
 */
async function probeAccess(ref: HostedRef, paths: string[]): Promise<void> {
  if (paths.length === 0) throw new ApiError(404, NO_ACCESS);
  for (const path of paths.slice(0, PROBE_TRIES)) {
    const query = new URLSearchParams({ repo: `${ref.owner}/${ref.repo}`, sha: ref.sha, path });
    const res = await fetch(`${apiBase()}/api/private/source?${query}`, { cache: "no-store", credentials: "same-origin" });
    if (res.status === 200) return;
    if (res.status === 401) throw new ApiError(401, SIGN_IN_PRIVATE);
    if (res.status === 404) continue;
    throw new ApiError(res.status, `could not confirm access to ${ref.owner}/${ref.repo} (${res.status})`);
  }
  throw new ApiError(404, NO_ACCESS);
}

/** Starts a probe for an account and project, and caches its success for ACCESS_TTL_MS unless the session ended meanwhile. */
function startAccessCheck(ref: HostedRef, id: string, key: string): Promise<void> {
  const epoch = accessEpoch;
  const check = (async () => {
    await probeAccess(ref, await probePaths(id));
    if (epoch === accessEpoch) accessChecked.set(key, Date.now() + ACCESS_TTL_MS);
  })();
  accessInFlight.set(key, check);
  const forget = (): void => {
    if (accessInFlight.get(key) === check) accessInFlight.delete(key);
  };
  check.then(forget, forget);
  return check;
}

/**
 * Confirms the signed-in account may read a private commit, by probing one of the files the saved index `id` lists. Successes
 * are cached per account and project for ACCESS_TTL_MS; failures are not cached, and a check already running is shared.
 */
async function confirmAccess(ref: HostedRef, login: string, id: string): Promise<void> {
  const key = `${login.toLowerCase()}|${projectIdOf({ ...ref, private: true })}`;
  const until = accessChecked.get(key);
  if (until !== undefined && Date.now() < until) return;
  await (accessInFlight.get(key) ?? startAccessCheck(ref, id, key));
}

/** The base a saved index's files are read under (see SAVED_PREFIX in staticApi.ts). */
function savedBase(id: string): string {
  return `${SAVED_PREFIX}${id}/`;
}

/** Whether an index of this id is kept: in memory for this tab, or saved. Undefined when it is not. A broken store counts as not kept. */
async function keptIndex(id: string): Promise<{ owner?: string; private: boolean } | undefined> {
  const held = unsavedIndex(id);
  if (held) return { owner: held.account, private: held.private };
  const saved: SavedIndex | undefined = await readSavedIndex(id).catch(() => undefined);
  if (!saved) return undefined;
  return { owner: privateOwnerOf(id), private: saved.private };
}

/** The run request that indexes a commit, as the page asks for it. */
function commitRequest(ref: HostedRef, account?: string): IndexRunRequest {
  return { owner: ref.owner, repo: ref.repo, ref: ref.sha, private: ref.private === true, ...(account !== undefined ? { account } : {}) };
}

const STATUS_BY_CODE: Record<string, number> = { auth_required: 401, forbidden: 403, not_found: 404, no_access: 404, too_large: 413, rate_limited: 429 };

/** The error a page sees for a failed run: an ApiError with the run's code and any wait. */
export function toRequestError(e: unknown): ApiError {
  if (e instanceof IndexRequestError) return e;
  if (e instanceof IndexRunError) return new IndexRequestError(STATUS_BY_CODE[e.code] ?? 0, e.code, e.message, e.retryAfter);
  if (e instanceof ApiError) return new IndexRequestError(e.status, e.status === 401 ? "auth_required" : e.status === 404 ? "no_access" : "index_failed", e.message);
  return new IndexRequestError(0, "index_failed", messageOf(e, "indexing failed"));
}

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error && e.message !== "" ? e.message : fallback;
}

/**
 * The base of a project's files: where the static api reads them. A public commit is read from its saved index, indexed in
 * the browser first when it has none. A private one is read only after the signed-in account has been confirmed to read it
 * and is the one that saved it. The argument is the storage root, which nothing reads any more.
 */
export function hostedBaseFor(_root: string): (projectId: string) => Promise<string> {
  return (id) => {
    const ref = parseProjectId(id);
    if (!ref) throw new ApiError(404, `no hosted project ${id}`);
    return ref.private ? privateBase(ref) : publicBase(ref);
  };
}

async function publicBase(ref: HostedRef): Promise<string> {
  const id = projectIdOf({ ...ref, private: false });
  if (await keptIndex(id)) return savedBase(id);
  const done = await indexCommit(commitRequest(ref));
  return savedBase(done.id);
}

/**
 * The saved base of a private commit, for the signed-in account. 401 when not signed in, 404 when GitHub gives no access, 403
 * when another account saved it. A kept index is checked before it is used. A private commit that is not kept yet is indexed
 * as this account, and that index is checked the same way; when the check refuses it, the index is removed again.
 */
export async function privateBase(ref: HostedRef): Promise<string> {
  const id = projectIdOf({ ...ref, private: true });
  const me = await authMe();
  if (!me.signedIn || me.login === undefined) throw new ApiError(401, SIGN_IN_PRIVATE);
  const kept = await keptIndex(id);
  if (kept) {
    await confirmAccess(ref, me.login, id);
    if ((kept.owner ?? "").toLowerCase() !== me.login.toLowerCase()) throw new ApiError(403, OTHER_ACCOUNT);
    return savedBase(id);
  }
  const done = await indexCommit(commitRequest(ref, me.login));
  try {
    await confirmAccess(ref, me.login, done.id);
  } catch (e) {
    await forgetPrivateIndex(done.id).catch(() => undefined);
    throw e;
  }
  return savedBase(done.id);
}

/** Runs an index for a commit and waits for it, converting a failure to the page's error. */
async function indexCommit(req: IndexRunRequest): Promise<IndexedRun> {
  let run: IndexRun;
  try {
    run = startIndexRun(req);
    return await run.result;
  } catch (e) {
    throw toRequestError(e);
  }
}

/** Reads one file of a saved index: from memory for an index this tab could not save, else from IndexedDB. */
async function savedFile(id: string, name: string): Promise<string | undefined> {
  const held = unsavedIndex(id);
  if (held) return held.files[name];
  return readIndexFile(id, name);
}

setSavedFileReader(savedFile);

/**
 * Makes sure a project's index is kept in this browser, indexing the commit when it is not (for a link to a commit that was
 * never indexed here). Resolves with the project id once it is kept; rejects with the run's error.
 */
export async function ensureHostedIndex(id: string): Promise<string> {
  await hostedBaseFor("")(id);
  return id;
}

/** The GitHub raw URL of one file at the indexed commit. Each path segment is encoded, so spaces and "#" survive. */
export function rawSourceUrl(ref: HostedRef, path: string): string {
  return `https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${ref.sha}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** A thrown index request: the HTTP status (0 when no request was made), the code, its message and any wait. */
export class IndexRequestError extends ApiError {
  readonly code: string;
  /** Seconds until a rate limit lifts, when the source says. */
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(status, message);
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The run for a commit as the status shows it, or undefined when no run was started here and the commit is not kept. */
export async function readStatus(ref: HostedRef): Promise<IndexStatus | undefined> {
  const repo = `${ref.owner}/${ref.repo}`;
  let account: string | undefined;
  if (ref.private) {
    const me = await authMe();
    if (!me.signedIn || me.login === undefined) return undefined;
    account = me.login;
  }
  const run = latestRun(commitRequest(ref, account));
  if (run?.state === "running") {
    const p = run.progress;
    return { repo, sha: ref.sha, state: "running", ...(p?.phase !== undefined ? { phase: p.phase } : {}), ...(p?.done !== undefined ? { done: p.done } : {}), ...(p?.total !== undefined ? { total: p.total } : {}) };
  }
  if (run?.state === "failed" && run.error) {
    return { repo, sha: ref.sha, state: "failed", error: { code: run.error.code, message: run.error.message } };
  }
  return (await keptIndex(projectIdOf(ref))) ? { repo, sha: ref.sha, state: "done" } : undefined;
}

/** Saved public indexes of a repository, newest first, as the latest-index record. */
function toLatest(s: SavedIndex): LatestIndex {
  return { repo: `${s.owner}/${s.repo}`, sha: s.sha, ...(s.ref !== undefined ? { ref: s.ref } : {}), indexedAt: s.meta.capturedAt, nodes: s.meta.nodes, files: s.meta.files };
}

function sameRepo(s: SavedIndex, owner: string, repo: string): boolean {
  return s.owner.toLowerCase() === owner.toLowerCase() && s.repo.toLowerCase() === repo.toLowerCase();
}

/** The newest saved public index of a repository, or undefined when none is kept in this browser. */
export async function readLatest(_root: string, owner: string, repo: string): Promise<LatestIndex | undefined> {
  const found = (await listSavedIndexes()).find((s) => !s.private && sameRepo(s, owner, repo));
  return found ? toLatest(found) : undefined;
}

/** The newest saved private index of a repository the signed-in account saved, or undefined. Signed out is a 401. */
export async function readPrivateLatest(owner: string, repo: string): Promise<LatestIndex | undefined> {
  const me = await authMe();
  if (!me.signedIn || me.login === undefined) throw new ApiError(401, SIGN_IN_PRIVATE);
  const found = (await listSavedIndexes()).find((s) => s.private && sameRepo(s, owner, repo) && (privateOwnerOf(s.id) ?? "").toLowerCase() === me.login?.toLowerCase());
  return found ? toLatest(found) : undefined;
}

/** The storage key of a ref's pointer under a repository folder. Kept for the pages' tests; nothing reads it any more. */
export function refPointerUrl(root: string, owner: string, repo: string, ref: string): string {
  const name = ref === "@default" ? "%40default" : encodeURIComponent(encodeURIComponent(ref));
  return `${root}gh/${owner}/${repo}/refs/${name}.json`;
}

/** Where a branch pointed when it was last indexed in this browser (public), or undefined when it was never indexed here. */
export async function readRefPointer(_root: string, owner: string, repo: string, ref: string): Promise<RefPointer | undefined> {
  const found = (await listSavedIndexes()).find((s) => !s.private && s.ref === ref && sameRepo(s, owner, repo));
  return found ? { ref, sha: found.sha, indexedAt: found.meta.capturedAt } : undefined;
}

/** The same for a private repository the signed-in account saved. Signed out is a 401. */
export async function readPrivateRefPointer(owner: string, repo: string, ref: string): Promise<RefPointer | undefined> {
  const me = await authMe();
  if (!me.signedIn || me.login === undefined) throw new ApiError(401, SIGN_IN_PRIVATE);
  const found = (await listSavedIndexes()).find((s) => s.private && s.ref === ref && sameRepo(s, owner, repo) && (privateOwnerOf(s.id) ?? "").toLowerCase() === me.login?.toLowerCase());
  return found ? { ref, sha: found.sha, indexedAt: found.meta.capturedAt } : undefined;
}

/** meta of an indexed commit saved in this browser: the ref it was taken from and when. Public commits only. */
export async function readIndexMeta(_root: string, ref: HostedRef): Promise<{ ref?: string; capturedAt?: string } | undefined> {
  if (ref.private) return undefined;
  const saved = await readSavedIndex(projectIdOf(ref)).catch(() => undefined);
  if (!saved) return undefined;
  return { ...(saved.ref !== undefined ? { ref: saved.ref } : {}), capturedAt: saved.meta.capturedAt };
}

/**
 * The saved indexes, newest first. Private ones are listed only to the signed-in account that saved them. Signed out, a
 * private index is not listed at all.
 */
export async function recentIndexes(_root?: string): Promise<RecentIndex[]> {
  const saved = await listSavedIndexes().catch((): SavedIndex[] => []);
  const hasPrivate = saved.some((s) => s.private);
  const me = hasPrivate ? await authMe() : undefined;
  const out: RecentIndex[] = [];
  for (const s of saved) {
    if (s.private && !(me?.signedIn && me.login !== undefined && (privateOwnerOf(s.id) ?? "").toLowerCase() === me.login.toLowerCase())) continue;
    out.push({
      repo: `${s.owner}/${s.repo}`,
      sha: s.sha,
      indexedAt: s.meta.capturedAt,
      nodes: s.meta.nodes,
      files: s.meta.files,
      private: s.private,
    });
  }
  return out;
}

/**
 * A private repository's branch, tag or default branch resolved to its commit on the server, with the signed-in access. The
 * browser cannot do it: the GitHub token is in an httpOnly cookie. Failures are run errors: 401 is sign-in, 404 is no access.
 */
export async function resolvePrivateRef(owner: string, repo: string, ref: string | undefined, signal?: AbortSignal): Promise<{ sha: string; ref: string }> {
  const query = new URLSearchParams({ owner, repo, resolve: "1" });
  if (ref !== undefined) query.set("ref", ref);
  const label = ref ?? "the default branch";
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/api/private/archive?${query}`, { cache: "no-store", credentials: "same-origin", signal });
  } catch {
    throw new IndexRunError("network", `could not reach the server to find ${label} of ${owner}/${repo}`);
  }
  if (res.status === 401) throw new IndexRunError("auth_required", SIGN_IN_PRIVATE);
  if (res.status === 404) throw new IndexRunError("no_access", NO_ACCESS);
  if (!res.ok) throw new IndexRunError(res.status === 502 ? "upstream_error" : "index_failed", `could not find ${label} of ${owner}/${repo} (${res.status})`);
  const data = (await res.json().catch(() => undefined)) as { sha?: unknown; ref?: unknown } | undefined;
  if (!data || typeof data.sha !== "string" || typeof data.ref !== "string") {
    throw new IndexRunError("index_failed", `GitHub did not name a commit for ${label} of ${owner}/${repo}`);
  }
  return { sha: data.sha, ref: data.ref };
}

/**
 * Starts an index run for a repository in this browser. A private run is started for the signed-in account (401 when not
 * signed in). A private run at a commit starts at once; one at a branch, a tag or the default branch resolves that ref first
 * (every time, so a re-index reads the branch's current commit). Shares a run already going for the same repository, ref and account.
 */
export async function startHostedIndex(req: { owner: string; repo: string; ref?: string; private?: boolean }): Promise<IndexRun> {
  if (!req.private) return startIndexRun({ owner: req.owner, repo: req.repo, ...(req.ref !== undefined ? { ref: req.ref } : {}) });
  const me = await authMe();
  if (!me.signedIn || me.login === undefined) throw new ApiError(401, SIGN_IN_PRIVATE);
  const { owner, repo, ref } = req;
  if (ref !== undefined && SHA.test(ref)) return startIndexRun({ owner, repo, ref, private: true, account: me.login });
  return startIndexRun({
    owner,
    repo,
    ...(ref !== undefined ? { ref } : {}),
    private: true,
    account: me.login,
    resolveRef: (signal) => resolvePrivateRef(owner, repo, ref, signal),
  });
}

/**
 * Indexes a repository in this browser at a commit, or at the ref when one is given (default: the repository's default branch),
 * and waits for it to finish. A failure rejects with an IndexRequestError carrying the code and any retry wait.
 * `opts.private` runs it as a private repository for the signed-in account (a branch or tag is resolved on the server first).
 */
export async function requestIndex(repo: string, ref?: string, opts: { private?: boolean } = {}): Promise<IndexReply> {
  const [owner = "", name = ""] = repo.split("/");
  if (!isRepoName(owner, name)) throw new IndexRequestError(400, "bad_repo", `not a repository: ${repo}`);
  let done: IndexedRun;
  try {
    const run = await startHostedIndex({ owner, repo: name, ...(ref !== undefined ? { ref } : {}), private: opts.private === true });
    done = await run.result;
  } catch (e) {
    throw toRequestError(e);
  }
  return {
    state: "done",
    repo: `${done.owner}/${done.repo}`,
    sha: done.sha,
    ...(done.ref !== undefined ? { ref: done.ref } : {}),
    upToDate: false,
    visibility: done.private ? "private" : "public",
  };
}

/**
 * The signed-in state from GET /api/auth/me. Any non-200 answer or a failed request is "sign-in is off": the page then shows
 * no sign-in controls.
 */
export async function authMe(): Promise<AuthState> {
  const off: AuthState = { enabled: false, signedIn: false };
  try {
    const res = await fetch(`${apiBase()}/api/auth/me`, { cache: "no-store", credentials: "same-origin" });
    if (res.status !== 200) return off;
    const data = (await res.json()) as Partial<AuthState>;
    const state: AuthState = { enabled: data.enabled === true, signedIn: data.signedIn === true };
    if (typeof data.login === "string") state.login = data.login;
    if (typeof data.avatarUrl === "string") state.avatarUrl = data.avatarUrl;
    if (typeof data.installUrl === "string") state.installUrl = data.installUrl;
    return state;
  } catch {
    return off;
  }
}

/**
 * Ends the session. Every access check is forgotten and the private indexes saved in this browser are removed first, whether
 * or not the server accepts the sign-out, so neither stays behind for the next visitor.
 */
export async function signOut(): Promise<void> {
  clearAccessChecks();
  let cleared: unknown;
  try {
    await forgetPrivateIndexes();
  } catch (e) {
    cleared = e;
  }
  const res = await fetch(`${apiBase()}/api/auth/logout`, { method: "POST", cache: "no-store", credentials: "same-origin" });
  if (!res.ok) throw new ApiError(res.status, `sign-out failed (${res.status})`);
  if (cleared !== undefined) throw new ApiError(500, messageOf(cleared, "the saved private indexes could not be removed"));
}

/** The repositories the Insight app can see for the signed-in user (the first page of each installation). */
export async function privateRepos(): Promise<PrivateRepos> {
  const res = await fetch(`${apiBase()}/api/private/repos`, { cache: "no-store", credentials: "same-origin" });
  if (res.status === 401) throw new ApiError(401, SIGN_IN_PRIVATE);
  if (!res.ok) throw new ApiError(res.status, `could not list your repositories (${res.status})`);
  const data = (await res.json()) as { repos?: unknown; installUrl?: unknown };
  const repos: PrivateRepo[] = [];
  for (const entry of Array.isArray(data.repos) ? (data.repos as Partial<PrivateRepo>[]) : []) {
    if (typeof entry.repo !== "string" || !/^[^/]+\/[^/]+$/.test(entry.repo)) continue;
    const row: PrivateRepo = { repo: entry.repo, private: entry.private === true };
    if (typeof entry.defaultBranch === "string") row.defaultBranch = entry.defaultBranch;
    repos.push(row);
  }
  return { repos, ...(typeof data.installUrl === "string" ? { installUrl: data.installUrl } : {}) };
}

/** The sign-in link: GitHub's flow starts at /api/auth/login, and the callback returns the visitor to `returnHash`. */
export function signInUrl(returnHash: string): string {
  return `${apiBase()}/api/auth/login?return=${encodeURIComponent(returnHash)}`;
}

const sourceCache = new Map<string, Promise<string | undefined>>();

/** One public source file of an indexed commit, read from raw.githubusercontent.com. A file GitHub does not have is undefined. */
async function publicSourceText(ref: HostedRef, path: string): Promise<string | undefined> {
  const res = await fetch(rawSourceUrl(ref, path));
  if (res.status === 404) return undefined;
  if (!res.ok) throw new ApiError(res.status, `GitHub answered ${res.status} for ${path}`);
  return res.text();
}

/** One source file of a private commit, read through the server with the signed-in user's access. */
async function privateSourceText(ref: HostedRef, path: string): Promise<string | undefined> {
  const query = new URLSearchParams({ repo: `${ref.owner}/${ref.repo}`, sha: ref.sha, path });
  const res = await fetch(`${apiBase()}/api/private/source?${query}`, { credentials: "same-origin" });
  if (res.status === 404) return undefined;
  if (res.status === 401) throw new ApiError(401, SIGN_IN_PRIVATE);
  if (!res.ok) throw new ApiError(res.status, `could not read ${path} (${res.status})`);
  return res.text();
}

/** One source file of an indexed commit. Each file is fetched once. */
function rawSource(projectId: string, path: string): Promise<string | undefined> {
  const ref = parseProjectId(projectId);
  if (!ref) return Promise.resolve(undefined);
  const key = `${projectId}\n${path}`;
  let hit = sourceCache.get(key);
  if (!hit) {
    hit = ref.private ? privateSourceText(ref, path) : publicSourceText(ref, path);
    sourceCache.set(key, hit);
    hit.catch(() => sourceCache.delete(key));
  }
  return hit;
}

/** The project as the page shows it: the repository and its GitHub link, not the path the export ran in. */
function identifyHosted(projectId: string, project: Project): Project {
  const ref = parseProjectId(projectId);
  if (!ref) return project;
  const { progress: _progress, error: _error, ...rest } = project;
  return {
    ...rest,
    id: projectId,
    name: `${ref.owner}/${ref.repo}`,
    source: { kind: "git", url: `https://github.com/${ref.owner}/${ref.repo}` },
    status: "idle",
    queued: false,
  };
}

function projectOf(entry: RecentIndex): Project {
  const [owner = "", repo = ""] = entry.repo.split("/");
  return {
    id: projectIdOf({ owner, repo, sha: entry.sha, private: entry.private === true }),
    name: entry.repo,
    addedAt: entry.indexedAt,
    source: { kind: "git", url: `https://github.com/${entry.repo}` },
    allowBuildTools: false,
    status: "idle",
    queued: false,
  };
}

const readOnlyStatic = makeStaticApi(hostedBaseFor(""), {
  sourceFor: rawSource,
  identify: identifyHosted,
  readOnlyMessage: "Hosted indexes are read-only. Run Insight locally to add projects and re-index.",
});

/** The hosted build's api, with the same shape as the live api. */
export const hostedApi = {
  ...readOnlyStatic,
  health: async () => ({ ok: true, version: "hosted" }),
  projects: async (): Promise<Project[]> => (await recentIndexes()).map(projectOf),
  /** Indexes a GitHub repository in this browser at its default branch. `url` takes the same forms the home page does. */
  add: async (body: { path?: string; url?: string; name?: string; allowBuildTools: boolean }): Promise<Project> => {
    const parsed = parseRepoInput(body.url ?? "");
    if (!parsed.ok) throw new ApiError(400, parsed.error);
    const repo = `${parsed.owner}/${parsed.repo}`;
    const reply = await requestIndex(repo);
    const id = projectIdOf({ owner: parsed.owner, repo: parsed.repo, sha: reply.sha, private: reply.visibility === "private" });
    return identifyHosted(id, projectOf({ repo, sha: reply.sha, indexedAt: new Date().toISOString(), nodes: 0, files: 0, private: reply.visibility === "private" }));
  },
};
