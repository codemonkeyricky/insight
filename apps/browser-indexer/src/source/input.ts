// Repository names: the same rules as apps/hosted/src/github.ts (parseRepoInput, checkRef).
import { SourceError } from "./types.js";

export interface RepoRef {
  owner: string;
  repo: string;
  /** The branch, tag or sha given in the URL (/tree/<ref>), if any. */
  ref?: string;
}

const OWNER = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;
const REPO = /^[a-z0-9._-]{1,100}$/i;
const REF = /^[A-Za-z0-9._/-]{1,200}$/;

/**
 * Parses "owner/repo" or a github.com URL (optionally /tree/<ref>, with a trailing .git or slash). Names are lowercased,
 * as the hosted indexer does, because GitHub's names are case-insensitive.
 */
export function parseRepoInput(input: string): RepoRef {
  const text = input.trim();
  if (text === "") throw new SourceError("bad_request", "empty repository");
  let owner: string | undefined;
  let repo: string | undefined;
  let ref: string | undefined;

  if (/^(https?:\/\/)?(www\.)?github\.com\//i.test(text)) {
    if (/^http:\/\//i.test(text)) throw new SourceError("bad_request", "use an https:// GitHub URL");
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (url.search !== "" || url.hash !== "") throw new SourceError("bad_request", "a GitHub URL may not have a query or fragment");
    const parts = url.pathname.split("/").filter((p) => p !== "");
    if (parts.length < 2) throw new SourceError("bad_request", "expected github.com/<owner>/<repo>");
    [owner, repo] = parts as [string, string];
    repo = repo.replace(/\.git$/i, "");
    const rest = parts.slice(2);
    if (rest.length > 0) {
      if (rest[0] !== "tree" || rest.length < 2) throw new SourceError("bad_request", "only /tree/<ref> may follow the repository");
      ref = rest.slice(1).join("/");
    }
  } else if (/^[^/\s:]+\/[^/\s:]+$/.test(text)) {
    [owner, repo] = text.split("/") as [string, string];
    repo = repo.replace(/\.git$/i, "");
  } else {
    throw new SourceError("bad_request", "expected owner/repo or a https://github.com/ URL");
  }

  owner = owner.toLowerCase();
  repo = repo.toLowerCase();
  if (!OWNER.test(owner)) throw new SourceError("bad_request", `invalid owner: ${owner}`);
  if (!REPO.test(repo) || repo === "." || repo === "..") throw new SourceError("bad_request", `invalid repository name: ${repo}`);
  if (ref !== undefined) return { owner, repo, ref: checkRef(ref) };
  return { owner, repo };
}

/** A branch, tag or sha: letters, digits, ".", "_", "-" and "/", no empty or dot segments. Returns it unchanged. */
export function checkRef(ref: string): string {
  if (!REF.test(ref) || ref.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new SourceError("bad_request", `invalid ref: ${ref}`);
  }
  return ref;
}

/** Checks an owner and a repository name as given (case kept: the API matches names case-insensitively). */
export function checkNames(owner: string, repo: string): { owner: string; repo: string } {
  if (!OWNER.test(owner)) throw new SourceError("bad_request", `invalid owner: ${owner}`);
  if (!REPO.test(repo) || repo === "." || repo === "..") throw new SourceError("bad_request", `invalid repository name: ${repo}`);
  return { owner, repo };
}
