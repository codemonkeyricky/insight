import { useEffect, useState } from "react";
import { hrefView } from "../router";
import {
  authMe,
  ensureHostedIndex,
  projectIdOf,
  readLatest,
  readPrivateLatest,
  readPrivateRefPointer,
  readRefPointer,
  readStatus,
  signInUrl,
  startHostedIndex,
  storageRoot,
  type HostedRef,
} from "../hostedApi";
import type { IndexedRun, RunProgress } from "../indexClient";
import { failureOf, phaseLabel, REINDEXED_EVENT, type IndexFailure } from "../hostedRepo";
import { Workspace } from "../components/Workspace";

type View = { kind: "checking" } | { kind: "running"; progress: RunProgress | undefined } | { kind: "failed"; failure: IndexFailure };

/** The text for a public failure while signed in: the repository may be private, which the browser cannot index by name. */
function privateRefText(repo: string): string {
  return `${repo} could not be read as a public repository. A private repository is indexed from a commit link: open ${repo}@<commit>.`;
}

/** The progress of a run: its phase, and a bar when the run counts its work. */
function RunProgressView({ progress }: { progress: RunProgress | undefined }) {
  const phase = phaseLabel(progress?.phase);
  const total = progress?.total;
  const hasCount = total !== undefined && total > 0;
  const pct = hasCount ? Math.min(100, Math.round(((progress?.done ?? 0) / total) * 100)) : undefined;
  return (
    <div className="panel index-run">
      <p className="index-phase">
        <strong>{phase}</strong>
        {hasCount && (
          <span className="muted">
            {" "}
            {progress?.done ?? 0} of {total}
          </span>
        )}
      </p>
      <div
        className="index-bar"
        role="progressbar"
        aria-label="Indexing progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={pct === undefined ? phase : `${pct}%`}
      >
        <div className={pct === undefined ? "index-bar-fill indeterminate" : "index-bar-fill"} style={pct === undefined ? undefined : { width: `${pct}%` }} />
      </div>
      <p className="muted small">The index is built in this browser. The page opens it as soon as it is ready.</p>
    </div>
  );
}

/** The project a finished run is for, as the page's ref. */
function refOf(done: IndexedRun): HostedRef {
  return { owner: done.owner, repo: done.repo, sha: done.sha, private: done.private };
}

/**
 * #/gh/<owner>/<repo>, #/gh/<owner>/<repo>@<sha> and #/gh/<owner>/<repo>@<branch>: opens the repository's index when this browser
 * has it, or indexes it in this browser and shows that run's progress until it is done (then opens it) or fails (then says why,
 * with a way to try again). A private index is found only while signed in.
 */
export function HostedIndexPage({
  owner,
  repo,
  sha,
  branch,
  onOpened,
}: {
  owner: string;
  repo: string;
  sha?: string;
  /** #/gh/o/r@<branch>: the latest index of a branch. It opens in place, so the URL keeps showing @<branch>. */
  branch?: string;
  /** Called with the project id while a branch's index is open in place, and with undefined otherwise. */
  onOpened?: (id: string | undefined) => void;
}) {
  const [view, setView] = useState<View>({ kind: "checking" });
  const [openId, setOpenId] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const repoName = `${owner}/${repo}`;

  useEffect(() => {
    let live = true;
    let stop: (() => void) | undefined;
    const root = storageRoot();

    const open = (ref: HostedRef) => {
      if (!live) return;
      if (branch !== undefined) {
        const id = projectIdOf(ref);
        setOpenId(id);
        onOpened?.(id);
        return;
      }
      window.location.hash = hrefView(projectIdOf(ref), "flow");
    };
    const fail = (failure: IndexFailure) => {
      if (live) setView({ kind: "failed", failure });
    };
    /** Starts an index run and follows its progress. Resolves with the finished index; rejects with the run's error. */
    const track = async (req: { owner: string; repo: string; ref?: string; private?: boolean }): Promise<IndexedRun> => {
      const run = await startHostedIndex(req);
      if (!live) throw new Error("the page was left");
      setView({ kind: "running", progress: run.progress });
      stop = run.onProgress((progress) => {
        if (live) setView({ kind: "running", progress });
      });
      try {
        return await run.result;
      } finally {
        stop?.();
        stop = undefined;
      }
    };
    /** A public run's failure, with the private case named when the visitor is signed in. */
    const publicFailure = (e: unknown, signedIn: boolean): IndexFailure => {
      const f = failureOf(e, repoName, branch);
      if (signedIn && (f.code === "auth_required" || f.code === "not_found")) return { code: "private_ref", text: privateRefText(repoName) };
      return f;
    };

    /** A commit: opened when this browser has it, else indexed (public first; a signed-in visitor's private read when that refuses). */
    const commit = async (commitSha: string) => {
      const pub: HostedRef = { owner, repo, sha: commitSha, private: false };
      const priv: HostedRef = { ...pub, private: true };
      if ((await readStatus(pub))?.state === "done") return open(pub);
      const me = await authMe();
      if (me.signedIn && (await readStatus(priv))?.state === "done") {
        await ensureHostedIndex(projectIdOf(priv));
        return open(priv);
      }
      try {
        open(refOf(await track({ owner, repo, ref: commitSha })));
      } catch (e) {
        const f = failureOf(e, repoName);
        if (!me.signedIn || (f.code !== "auth_required" && f.code !== "not_found")) throw e;
        open(refOf(await track({ owner, repo, ref: commitSha, private: true })));
      }
    };
    /** A branch or the default branch: opened when this browser has its latest, else indexed (public only; see privateRefText). */
    const named = async (name: string | undefined) => {
      const me = await authMe();
      if (name !== undefined) {
        const pointer = await readRefPointer(root, owner, repo, name);
        if (!live) return;
        if (pointer) return open({ owner, repo, sha: pointer.sha });
        if (me.signedIn) {
          const priv = await readPrivateRefPointer(owner, repo, name);
          if (!live) return;
          if (priv) return open({ owner, repo, sha: priv.sha, private: true });
        }
      } else {
        const latest = await readLatest(root, owner, repo);
        if (!live) return;
        if (latest) return open({ owner, repo, sha: latest.sha });
        if (me.signedIn) {
          const priv = await readPrivateLatest(owner, repo);
          if (!live) return;
          if (priv) return open({ owner, repo, sha: priv.sha, private: true });
        }
      }
      try {
        open(refOf(await track(name === undefined ? { owner, repo } : { owner, repo, ref: name })));
      } catch (e) {
        fail(publicFailure(e, me.signedIn));
      }
    };

    const run = async () => {
      setView({ kind: "checking" });
      setOpenId(undefined);
      onOpened?.(undefined);
      if (sha) return commit(sha);
      return named(branch);
    };
    run().catch((e: unknown) => fail(failureOf(e, repoName, branch)));

    const again = () => setAttempt((n) => n + 1);
    window.addEventListener(REINDEXED_EVENT, again);
    return () => {
      live = false;
      stop?.();
      window.removeEventListener(REINDEXED_EVENT, again);
    };
  }, [owner, repo, sha, branch, attempt]);

  if (openId !== undefined && branch !== undefined) {
    return <Workspace key={openId} id={openId} tab="flow" scope="" />;
  }

  return (
    <section className="home index-page">
      <p>
        <a href="#/">Home</a>
      </p>
      <h1>
        {repoName}
        {sha && <span className="muted index-sha"> @{sha.slice(0, 7)}</span>}
        {branch && <span className="muted index-sha"> @{branch}</span>}
      </h1>

      {view.kind === "checking" && (
        <p className="muted" role="status">
          Looking for an index of {repoName}
        </p>
      )}

      {view.kind === "running" && <RunProgressView progress={view.progress} />}

      {view.kind === "failed" && (
        <div className="panel index-error" role="alert">
          <p className="error">{view.failure.text}</p>
          <div className="row">
            {view.failure.code === "auth_required" && <a href={signInUrl(window.location.hash || "#/")}>Sign in with GitHub</a>}
            <button type="button" className="add-submit" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
            <a href="#/">Back to home</a>
          </div>
        </div>
      )}
    </section>
  );
}
