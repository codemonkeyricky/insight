// The files of the slim static export, built from one finished index. Each file is the JSON a server read route answers
// for the same project, built here from the reader functions of @insight/server/reader instead of over HTTP. Nothing
// here starts a server, so this runs where Fastify cannot.
import type { IndexReport } from "@insight/indexer";
import { projectPaths } from "@insight/indexer";
import { edgeTargets, type ProjectRoot } from "@insight/sdk";
import {
  allFindings,
  flowSummary,
  lensRecord,
  listFiles,
  loadSnapshot,
  overview,
  publicProject,
  scopeArchPayload,
  scopeLensListing,
  scopeLensRun,
  serializedModelOf,
  type LastRun,
  type ProjectRecord,
  type ScopeLensRow,
  type ScopeReadOptions,
} from "@insight/server/reader";

/** The scope key of the project root, as the web app writes it. */
export const ROOT_KEY = "@root";

export interface ExportMeta {
  capturedAt: string;
  commit: string;
  nodes: number;
  edges: number;
  files: number;
}

export interface ExportResult {
  /** Relative path (as the static build reads it) to JSON text. */
  files: Map<string, string>;
  meta: ExportMeta;
}

/** A failed export. `code` is "too_large" when a cap was passed, "index_failed" otherwise. */
export class ExportError extends Error {
  readonly code: "too_large" | "index_failed";

  constructor(code: "too_large" | "index_failed", message: string) {
    super(message);
    this.name = "ExportError";
    this.code = code;
  }
}

/** What a finished run is built from: the folders it used, the project's identity, and the run's report. */
export interface FinishedIndex {
  /** The project folder the run read. */
  root: string;
  /** The state folder the run wrote: the index, the shards, the snapshots and the lens results. */
  stateDir: string;
  /** The project's id. It appears in project.json only. */
  id: string;
  /** The display name. */
  name: string;
  /** When the project was added, as an ISO time. */
  addedAt: string;
  /** When the run finished, as an ISO time. */
  finishedAt: string;
  /** The GitHub URL to show as the project's source. Without it the source is shown by name only. */
  url?: string;
  /** The commit label for meta.json. Defaults to the snapshot's commit, or "unknown". */
  commit?: string;
  /** The HEAD commit of the folder when it is a git repository, as the run recorded it. */
  gitCommit?: string;
  /** True when the folder had uncommitted changes. Undefined when it is not a git repository. */
  dirty?: boolean;
  /** The report runIndex returned. */
  report: IndexReport;
}

/** The last-run record the server keeps on a project, built from a run's report the way the job runner builds it. */
export function lastRunOf(input: Pick<FinishedIndex, "report" | "gitCommit" | "dirty" | "finishedAt">): LastRun {
  const { report } = input;
  return {
    snapshot: report.snapshot,
    ...(input.gitCommit !== undefined ? { commit: input.gitCommit } : {}),
    ...(input.dirty !== undefined ? { dirty: input.dirty } : {}),
    finishedAt: input.finishedAt,
    durationMs: report.durationMs,
    nodes: report.nodes,
    edges: report.edges,
    findings: report.findings,
    extracted: report.extracted.length,
    reused: report.reused,
    coverage: report.coverage,
    problems: report.problems,
    lenses: report.lenses.map(({ id, title, status, reason, reused, findings, notAnalysed }) => ({
      id,
      title,
      status,
      ...(reason !== undefined ? { reason } : {}),
      reused,
      findings,
      ...(notAnalysed !== undefined ? { notAnalysed } : {}),
    })),
  };
}

/** True when the lens's saved result has something to show: a finding, or a view with content. */
function resultHasContent(result: { findings: readonly unknown[]; views: readonly { type: string; nodes?: unknown[]; edges?: unknown[]; rows?: unknown[]; root?: unknown; transitions?: unknown[]; entities?: unknown[] }[] }): boolean {
  return result.findings.length > 0 || result.views.some((view) => {
    if (view.type === "graph") return (view.nodes?.length ?? 0) > 0 || (view.edges?.length ?? 0) > 0;
    if (view.type === "table") return (view.rows?.length ?? 0) > 0;
    if (view.type === "state-machine") return (view.transitions?.length ?? 0) > 0;
    if (view.type === "schema-diagram") return (view.entities?.length ?? 0) > 0;
    return view.root !== undefined;
  });
}

/**
 * Builds the export's files and meta from a finished run. The project is shown as the static build shows it: a GitHub
 * source when a URL is given, otherwise the name, never the local folder. Only the root scope's lens results are kept,
 * and only those with something to show.
 */
export async function buildExportFiles(input: FinishedIndex): Promise<ExportResult> {
  const paths = projectPaths(input.root, input.stateDir);
  // The server's scope reads with no project plugins and no build tools: the hosted settings.
  const scopeRead: ScopeReadOptions = { projectPlugins: false };
  const projectRoot: ProjectRoot = { path: input.root, name: input.name, allowBuildTools: false };
  const record: ProjectRecord = {
    id: input.id,
    name: input.name,
    addedAt: input.addedAt,
    source: { kind: "path", path: input.root },
    stateDir: input.stateDir,
    allowBuildTools: false,
    status: "idle",
    last: lastRunOf(input),
  };
  // Nothing runs alongside the export, so no project is indexing or queued.
  const idle = { isIndexing: () => false, isQueued: () => false, progressOf: () => undefined };

  const ov = overview(record, idle, paths);
  if (!ov.snapshot) throw new ExportError("index_failed", "indexing produced no snapshot");
  const snapshot = ov.snapshot.id;
  const commit = input.commit ?? ov.snapshot.commit ?? "unknown";

  const shown = {
    ...publicProject(record, idle),
    source: input.url ? { kind: "git" as const, url: input.url } : { kind: "path" as const, path: input.name },
    status: "idle" as const,
    queued: false,
    error: undefined,
  };
  ov.project = shown;
  ov.snapshots = ov.snapshots.filter((s) => s.id === snapshot);

  const lenses: Record<string, unknown> = {};
  for (const l of ov.lenses) lenses[l.id] = lensRecord(paths, snapshot, l.id);
  const findings = allFindings(paths, snapshot);
  const fileList = listFiles(paths, snapshot);
  const modelJson = serializedModelOf(paths, snapshot);
  const flowSummaryJson = { snapshot, files: flowSummary(paths, snapshot) };

  // The root scope's lens listing, with each ok lens's result saved only when it has something to show. The listing is
  // read again after the runs, since a run stores its result and changes the listing's status.
  const initial = await scopeLensListing(paths, snapshot, "", scopeRead);
  const runs = new Map<string, Awaited<ReturnType<typeof scopeLensRun>>>();
  for (const row of initial.lenses) {
    runs.set(row.id, await scopeLensRun(paths, snapshot, "", row.id, projectRoot, input.stateDir, scopeRead));
  }
  const listing = await scopeLensListing(paths, snapshot, "", scopeRead);
  const listed: (ScopeLensRow & { hasContent?: boolean })[] = listing.lenses;
  for (const row of listed) {
    const run = runs.get(row.id);
    if (row.status === "ok" && run) row.hasContent = resultHasContent(run.lens.result ?? { findings: [], views: [] });
  }
  const arch = scopeArchPayload(paths, snapshot, "");

  // The graph: every node and edge of the snapshot, with the edges that point at each node.
  const snap = loadSnapshot(paths, snapshot);
  const nodes = [...snap.nodes.values()];
  const incoming: Record<string, number[]> = {};
  snap.edges.forEach((e, i) => {
    for (const t of edgeTargets(e).nodes) (incoming[t] ??= []).push(i);
  });
  const graph = { snapshot, nodes, edges: snap.edges, incoming };

  const meta: ExportMeta = {
    capturedAt: new Date().toISOString(),
    commit,
    nodes: nodes.length,
    edges: snap.edges.length,
    files: fileList.length,
  };

  const files = new Map<string, string>();
  const put = (rel: string, value: unknown) => files.set(rel, JSON.stringify(value));
  put("project.json", { project: shown, overview: ov });
  put("lenses.json", lenses);
  put("findings.json", findings);
  put("graph.json", graph);
  put("model.json", modelJson);
  put("files.json", fileList);
  put("flow-summary.json", flowSummaryJson);
  put("meta.json", meta);
  put(`scope/${ROOT_KEY}/lenses.json`, listing);
  for (const row of listed) {
    const run = runs.get(row.id);
    if (row.status === "ok" && row.hasContent === true && run !== undefined) put(`scope/${ROOT_KEY}/${row.id}.json`, run);
  }
  put(`scope/${ROOT_KEY}/arch.json`, arch);

  return { files, meta };
}
