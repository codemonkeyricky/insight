// The hosted build's api. Each indexed commit is a project whose id is gh~<owner>~<repo>~<sha> (public) or
// ghp~<owner>~<repo>~<sha> (private). An index is built in the visitor's browser (a Web Worker, see indexClient.ts) and kept
// in IndexedDB (indexStore.ts); its files are read from there. Nothing is read from the storage service, and indexing never
// asks the server. The server is asked only who is signed in, whether the signed-in user may read a private repository
// (GET /api/private/grant), which repositories they can see, and a private repository's source (/api/private/source).
import type { Project } from "./api";
import { ApiError } from "./apiError";
import { isRepoName, parseRepoInput } from "./hostedRepo";
import { SAVED_PREFIX, makeStaticApi, setSavedFileReader } from "./staticApi";
import {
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

/** A grant is renewed this long before its expiry, so a check never starts with one that is about to lapse. */
const GRANT_MARGIN_MS = 5 * 60 * 1000;

/**
 * An expiry as epoch milliseconds. A number is seconds when it is small (unix seconds) and milliseconds otherwise; a string
 * is an ISO time. Undefined when it is neither.
 */
export function expiryMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value === "string") {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/** The access check's cache, per account and project: the time from which the check is made again. 0 means never cached. */
const accessChecked = new Map<string, number>();
const accessInFlight = new Map<string, Promise<number>>();

/** GET /api/private/grant: 401 is not signed in, 404 is no access. Resolves with the time the answer stops being trusted. */
async function fetchAccess(ref: HostedRef): Promise<number> {
  const repo = encodeURIComponent(`${ref.owner}/${ref.repo}`);
  const res = await fetch(`${apiBase()}/api/private/grant?repo=${repo}&sha=${ref.sha}`, { cache: "no-store", credentials: "same-origin" });
  if (res.status === 401) throw new ApiError(401, SIGN_IN_PRIVATE);
  if (res.status === 404) throw new ApiError(404, NO_ACCESS);
  if (!res.ok) throw new ApiError(res.status, `could not read ${ref.owner}/${ref.repo} (${res.status})`);
  const data = (await res.json().catch(() => ({}))) as { expiresAt?: unknown };
  const expires = expiryMs(data.expiresAt);
  return expires === undefined ? 0 : expires - GRANT_MARGIN_MS;
}

/** Confirms the signed-in account may read a private commit. Cached per account until 5 minutes before the grant expires. */
async function confirmAccess(ref: HostedRef, login: string): Promise<void> {
  const key = `${login.toLowerCase()}|${projectIdOf({ ...ref, private: true })}`;
  const until = accessChecked.get(key);
  if (until !== undefined && Date.now() < until) return;
  let flight = accessInFlight.get(key);
  if (!flight) {
    flight = fetchAccess(ref)
      .then((at) => {
        accessChecked.set(key, at);
        return at;
      })
      .finally(() => accessInFlight.delete(key));
    accessInFlight.set(key, flight);
  }
  await flight;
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

const STATUS_BY_CODE: Record<string, number> = { auth_required: 401, forbidden: 403, not_found: 404, too_large: 413, rate_limited: 429 };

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
 * when another account saved it. A private commit that is not kept yet is indexed as this account.
 */
export async function privateBase(ref: HostedRef): Promise<string> {
  const id = projectIdOf({ ...ref, private: true });
  const me = await authMe();
  if (!me.signedIn || me.login === undefined) throw new ApiError(401, SIGN_IN_PRIVATE);
  await confirmAccess(ref, me.login);
  const kept = await keptIndex(id);
  if (kept && (kept.owner ?? "").toLowerCase() !== me.login.toLowerCase()) throw new ApiError(403, OTHER_ACCOUNT);
  if (kept) return savedBase(id);
  const done = await indexCommit(commitRequest(ref, me.login));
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
 * Starts an index run for a repository in this browser. A private run is started for the signed-in account (401 when not
 * signed in). Shares a run already going for the same repository, ref and account.
 */
export async function startHostedIndex(req: { owner: string; repo: string; ref?: string; private?: boolean }): Promise<IndexRun> {
  if (!req.private) return startIndexRun({ owner: req.owner, repo: req.repo, ...(req.ref !== undefined ? { ref: req.ref } : {}) });
  const me = await authMe();
  if (!me.signedIn || me.login === undefined) throw new ApiError(401, SIGN_IN_PRIVATE);
  return startIndexRun({ owner: req.owner, repo: req.repo, ...(req.ref !== undefined ? { ref: req.ref } : {}), private: true, account: me.login });
}

/**
 * Indexes a repository in this browser at a commit, or at the ref when one is given (default: the repository's default branch),
 * and waits for it to finish. A failure rejects with an IndexRequestError carrying the code and any retry wait.
 * `opts.private` runs it as a private repository (needs a 40-hex ref and the signed-in account).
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
 * Ends the session. The private indexes saved in this browser are removed first, whether or not the server accepts the
 * sign-out, so none stays behind for the next visitor.
 */
export async function signOut(): Promise<void> {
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
