import { useEffect, useRef, useState, type FormEvent } from "react";
import { parseProjectId, readIndexMeta, readLatest, signInUrl, startHostedIndex, storageRoot, type HostedRef } from "../hostedApi";
import type { RunProgress } from "../indexClient";
import { failureOf, hrefHosted, isRefName, phaseLabel, REINDEXED_EVENT, relativeTime } from "../hostedRepo";

/** A run's status as the strip shows it: its phase, and its count when the run counts its work. */
export interface RunStatus {
  state?: "running" | "done" | "failed";
  phase?: string;
  done?: number;
  total?: number;
}

export type ReindexState =
  | { kind: "idle" }
  | { kind: "posting" }
  | { kind: "running"; status: RunStatus }
  | { kind: "uptodate"; sha: string }
  | { kind: "error"; message: string; signIn?: boolean };

export interface ReindexViewProps {
  sha: string;
  /** The ref the shown index came from, when known. */
  from?: string;
  indexedAt?: string;
  now: number;
  branch: string;
  state: ReindexState;
  onBranch: (value: string) => void;
  onSubmit: () => void;
}

/** "Indexed 0123456 from main · 3 days ago": the shown index, as far as it is known. */
export function indexedLine(sha: string, from: string | undefined, indexedAt: string | undefined, now: number): string {
  const when = indexedAt ? relativeTime(indexedAt, now) : "";
  return `Indexed ${sha.slice(0, 7)}${from ? ` from ${from}` : ""}${when ? ` · ${when}` : ""}`;
}

/** The hosted workspace's index strip: a branch field, Re-index latest, and one line on what is shown. Pure view. */
export function ReindexView({ sha, from, indexedAt, now, branch, state, onBranch, onSubmit }: ReindexViewProps) {
  const busy = state.kind === "posting" || state.kind === "running";
  const invalid = branch.trim() !== "" && !isRefName(branch.trim());
  const pct =
    state.kind === "running" && state.status.total !== undefined && state.status.total > 0
      ? Math.min(100, Math.round(((state.status.done ?? 0) / state.status.total) * 100))
      : undefined;
  return (
    <form
      className="idx-strip idx-hosted"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!busy && !invalid) onSubmit();
      }}
    >
      <input
        className="idx-branch"
        value={branch}
        onChange={(e) => onBranch(e.target.value)}
        placeholder="default branch"
        aria-label="Branch to re-index"
        aria-invalid={invalid}
        disabled={busy}
        autoComplete="off"
        spellCheck={false}
      />
      <button type="submit" disabled={busy || invalid} title="Index the newest commit of this branch in this browser">
        {busy ? "Indexing" : "Re-index latest"}
      </button>
      {state.kind === "running" ? (
        <div className="idx idx-hosted-run" role="status">
          <span className="idx-label">{phaseLabel(state.status.phase)}</span>
          <div className="idx-bar" role="progressbar" aria-label="Indexing progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <div className={pct === undefined ? "idx-fill is-uncounted" : "idx-fill"} style={pct === undefined ? { width: "100%", opacity: 0.35 } : { width: `${pct}%` }} />
          </div>
        </div>
      ) : state.kind === "posting" ? (
        <span className="idx-note" role="status">Checking GitHub</span>
      ) : state.kind === "uptodate" ? (
        <span className="idx-note idx-uptodate" role="status">Already up to date · {state.sha.slice(0, 7)}</span>
      ) : state.kind === "error" ? (
        <span className="error small idx-error" role="alert">
          {state.message}
          {state.signIn && (
            <>
              {" "}
              <a href={signInUrl(typeof window === "undefined" ? "#/" : window.location.hash || "#/")}>Sign in with GitHub</a>
            </>
          )}
        </span>
      ) : (
        <span className="idx-rest" title={indexedLine(sha, from, indexedAt, now)}>{indexedLine(sha, from, indexedAt, now)}</span>
      )}
      {state.kind === "running" && <span className="idx-rest idx-hosted-line">{indexedLine(sha, from, indexedAt, now)}</span>}
    </form>
  );
}

/** Opens the latest of a branch: the page's @<branch> route (reloading it in place when it is already the one showing). */
function openBranch(ref: HostedRef, branch: string): void {
  const target = hrefHosted(ref.owner, ref.repo, undefined, branch);
  if (window.location.hash === target) window.dispatchEvent(new Event(REINDEXED_EVENT));
  else window.location.hash = target;
}

const PRIVATE_REINDEX_TEXT = "Re-indexing a private repository is not available in this browser yet.";

/**
 * The hosted workspace's index control. It reads which ref the shown commit came from (meta.json, else latest.json), indexes the
 * branch's newest commit in this browser with the run's own progress, and then opens #/gh/o/r@<ref>. When the branch still points
 * at the shown commit, the index is re-read and the line says the branch is up to date.
 */
export function HostedReindex({ id }: { id: string }) {
  const ref = parseProjectId(id);
  const [from, setFrom] = useState<string>();
  const [indexedAt, setIndexedAt] = useState<string>();
  const [branch, setBranch] = useState("");
  const [state, setState] = useState<ReindexState>({ kind: "idle" });
  const touched = useRef(false);
  const mounted = useRef(false);
  const unsubscribe = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      unsubscribe.current?.();
      unsubscribe.current = undefined;
    };
  }, []);

  useEffect(() => {
    if (!ref) return;
    let live = true;
    touched.current = false;
    void (async () => {
      try {
        const root = storageRoot();
        const meta = await readIndexMeta(root, ref).catch(() => undefined);
        const latest = ref.private ? undefined : await readLatest(root, ref.owner, ref.repo).catch(() => undefined);
        if (!live) return;
        const same = latest?.sha === ref.sha ? latest : undefined;
        const found = meta?.ref ?? same?.ref;
        setFrom(found);
        setIndexedAt(meta?.capturedAt ?? same?.indexedAt);
        // The field starts at the index's ref, else the default branch (latest.json's ref is the default branch of its run).
        if (!touched.current) setBranch(found ?? latest?.ref ?? "");
      } catch {
        /* the line just shows what it knows */
      }
    })();
    return () => {
      live = false;
    };
  }, [id]);

  if (!ref) return null;

  const submit = async () => {
    const wanted = branch.trim();
    const repo = `${ref.owner}/${ref.repo}`;
    if (ref.private) {
      setState({ kind: "error", message: PRIVATE_REINDEX_TEXT });
      return;
    }
    setState({ kind: "posting" });
    try {
      const run = await startHostedIndex({ owner: ref.owner, repo: ref.repo, ...(wanted === "" ? {} : { ref: wanted }) });
      if (!mounted.current) return;
      const show = (progress: RunProgress | undefined) => setState({ kind: "running", status: { state: "running", ...progress } });
      show(run.progress);
      unsubscribe.current = run.onProgress((progress) => {
        if (mounted.current) show(progress);
      });
      const done = await run.result;
      unsubscribe.current?.();
      unsubscribe.current = undefined;
      if (!mounted.current) return;
      if (done.sha === ref.sha) setState({ kind: "uptodate", sha: done.sha });
      else {
        setState({ kind: "idle" });
        openBranch(ref, done.ref ?? wanted);
      }
    } catch (err) {
      unsubscribe.current?.();
      unsubscribe.current = undefined;
      if (!mounted.current) return;
      const failure = failureOf(err, repo, wanted || undefined);
      setState({ kind: "error", message: failure.text, ...(failure.code === "auth_required" ? { signIn: true } : {}) });
    }
  };

  return (
    <ReindexView
      sha={ref.sha}
      from={from}
      indexedAt={indexedAt}
      now={Date.now()}
      branch={branch}
      state={state}
      onBranch={(value) => {
        touched.current = true;
        setBranch(value);
        if (state.kind === "uptodate" || state.kind === "error") setState({ kind: "idle" });
      }}
      onSubmit={() => void submit()}
    />
  );
}
