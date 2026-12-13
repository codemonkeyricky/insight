// The slim static export of one indexed project: the JSON files the static web build reads. It calls runIndex directly
// and builds the files from the server's reader functions (@insight/server/reader), with the same run settings the hosted
// server uses. No Fastify and no server are started, so this runs where a server cannot (a browser Web Worker, later).
// No sources, no per-scope flows, no non-root scopes.
import { basename, join, resolve } from "node:path";
import { IndexLimitError, runIndex, type IndexLimits, type IndexReport } from "@insight/indexer";
import { HOSTED_LIMITS, headOf, isDirty } from "@insight/server/reader";
import { buildExportFiles, ExportError, type ExportResult } from "./payloads.js";

export { ExportError } from "./payloads.js";
export type { ExportMeta, ExportResult } from "./payloads.js";

export interface PhaseEvent {
  phase: string;
  done?: number;
  total?: number;
}

export interface ExportOptions {
  /** The project folder to index. */
  root: string;
  /** The project's display name. Defaults to the folder name. */
  name?: string;
  /** The commit label written to meta.json. Defaults to the snapshot's commit, or "unknown". */
  commit?: string;
  /** The server's home folder. Its state (the snapshot) is kept here, so pass a scratch folder. */
  home: string;
  /** Called on each indexing phase change, and on counted progress within a phase. */
  onPhase?: (p: PhaseEvent) => void;
  /** Caps on what the run reads. Defaults to the hosted caps. */
  limits?: IndexLimits;
  /** The GitHub URL to show as the project's source. Without it the source is shown by name only. */
  url?: string;
}

/**
 * Indexes the project folder and returns the export's files. A failed run is an ExportError: "too_large" when a cap was
 * hit, "index_failed" otherwise.
 */
export async function exportProject(opts: ExportOptions): Promise<ExportResult> {
  const root = resolve(opts.root);
  const name = opts.name ?? basename(opts.root);
  // The same short random id the registry gives a project.
  const id = globalThis.crypto.randomUUID().slice(0, 8);
  const addedAt = new Date().toISOString();
  // Always a fresh folder under home: a state folder committed in the analysed repo is never read or written.
  const stateDir = join(resolve(opts.home), "projects", id);
  // The run reads the folder's git state the way the server does for a local folder.
  const gitCommit = await headOf(root);
  const dirty = await isDirty(root);

  let report: IndexReport;
  try {
    report = await runIndex({
      projectPath: root,
      stateDir,
      full: true,
      allowBuildTools: false,
      projectPlugins: false,
      writeFeatureTables: false,
      limits: opts.limits ?? HOSTED_LIMITS,
      keepSnapshots: 1,
      commit: gitCommit,
      onPhase: (p) => opts.onPhase?.({ phase: p.phase, done: p.done, total: p.total }),
    });
  } catch (err) {
    if (err instanceof IndexLimitError) throw new ExportError("too_large", err.message);
    throw new ExportError("index_failed", err instanceof Error ? err.message : "indexing failed");
  }

  return buildExportFiles({
    root,
    stateDir,
    id,
    name,
    addedAt,
    finishedAt: new Date().toISOString(),
    url: opts.url,
    commit: opts.commit,
    gitCommit,
    dirty,
    report,
  });
}
