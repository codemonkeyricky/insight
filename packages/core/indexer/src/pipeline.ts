import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import picomatch from "picomatch";
import { CORE_FACETS, validateIR, type IRRecord } from "@insight/ir";
import type { Frontend, IRBatch, ProjectRoot } from "@insight/sdk";
import { link, type LinkShard } from "./linker.js";
import { loadPlugins, type DisabledPlugin, type LoadOptions } from "./loader.js";
import { diffTrees, scanProject, type StatCache, type TreeDiff, type TreeNode } from "./merkle.js";
import { formatBytes, type IndexLimits } from "./limits.js";
import { projectPaths, type ProjectPaths } from "./paths.js";
import { computeCoverage, type CoverageRow, type CoverageShard } from "./coverage.js";
import { KEEP_SNAPSHOTS, loadState, saveState, type FrontendState, type IndexState, type ShardEntry } from "./state.js";
import { gcShards, readShard, shardKey, shardName, writeShard } from "./shards.js";
import { deleteSnapshot, serializeDocument, snapshotExists, snapshotId, writeSnapshot } from "./snapshots.js";
import { canonicalJson, readJsonFile, sha256, writeFileAtomic } from "./util.js";
import { analysisPath, readAnalysis, runAnalysis, writeAnalysis, type AnalysisView, type LensRecord } from "./analyze.js";
import { notAnalysedOf, type NotAnalysed } from "./capabilities.js";
import { buildTables } from "./features/tables.js";
import { PRUNE_GRACE_MS, pruneFeatures, writeFeatures } from "./features/filestore.js";

/** The stages of a run, in the order they happen. */
export type IndexPhase = "scan" | "extract" | "link" | "analyze" | "save";

/** A structured progress event. Counts are set only for the phases that can count their work. */
export interface PhaseProgress {
  phase: IndexPhase;
  /** "Scanning files", "Extracting · typescript", "Linking", "Running lenses", "Saving". */
  label: string;
  /** Extract only: the frontend this event is about. */
  frontend?: string;
  /** Extract only: this frontend's 1-based position among the frontends that have files to extract. */
  step?: number;
  /** Extract only: the number of frontends with files to extract. Not set yet, see runIndex. */
  steps?: number;
  /** Counted phases only: units finished so far. */
  done?: number;
  /** Counted phases only: units in this phase. */
  total?: number;
}

export interface IndexOptions extends LoadOptions {
  /** Ignore every cached shard and re-extract everything. */
  full?: boolean;
  /** Whether build tools (bazel, cmake) may run. Off by default. */
  allowBuildTools?: boolean;
  /** Receives progress lines as they happen. */
  onProgress?: (line: string) => void;
  /** Receives structured phase events. A callback that throws is ignored, so it cannot fail the run. */
  onPhase?: (p: PhaseProgress) => void;
  /** The commit this tree was taken from, when known. Recorded on the snapshot. */
  commit?: string;
  /**
   * Where the generated state goes (index, shards, snapshots). Defaults to `<projectPath>/.insight`. The server
   * sets it to a folder under its home, so the user's folder stays clean.
   */
  stateDir?: string;
  /** Write the feature tables under <state>/features. Defaults to true; off for hosted and browser runs. */
  writeFeatureTables?: boolean;
  /** What lenses read: "tables" (the default) gives each lens its declared features, "legacy" the whole document. */
  analysisView?: AnalysisView;
  /** Narrow ambiguous call candidates by the build graph. Defaults to true. */
  narrowByBuildGraph?: boolean;
  /** Caps on what the run reads. Unset means no caps. Files over `maxFileBytes` are skipped with a warning. */
  limits?: IndexLimits;
  /** Snapshots kept per project, the newest first. Defaults to KEEP_SNAPSHOTS. */
  keepSnapshots?: number;
}

export interface IndexReport {
  projectPath: string;
  durationMs: number;
  snapshot: string;
  snapshotChanged: boolean;
  nodes: number;
  edges: number;
  findings: number;
  resolved: number;
  unresolved: number;
  /** Call edges whose candidates the build graph narrowed. */
  narrowed: number;
  /** Frontends that ran, with the number of files they cover. */
  frontends: { id: string; version: string; files: number }[];
  /** Frontends that did not run, and why. */
  skipped: { id: string; reason: string }[];
  disabled: DisabledPlugin[];
  /** Files re-extracted in this run. */
  extracted: { frontend: string; file: string }[];
  /** Files whose cached shard was reused. */
  reused: number;
  /** Files whose extraction failed, with the reason. An error finding records each in the snapshot. */
  failed: { frontend: string; file: string; message: string }[];
  /** Files no longer produced by any frontend. */
  removed: { frontend: string; file: string }[];
  changes: TreeDiff;
  /** Files whose content was read because the stat cache did not match. */
  rehashed: number;
  coverage: CoverageRow[];
  /** Problems the validator found in the linked IR. Empty for a healthy run. */
  problems: string[];
  logs: string[];
  /** One entry per lens: its status, and the number of findings it produced. */
  lenses: { id: string; title: string; status: LensRecord["status"]; reason?: string; reused: boolean; findings: number; notAnalysed?: NotAnalysed[] }[];
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function errorRecord(file: string, message: string): IRRecord {
  return { finding: { severity: "error", message, span: { file, start: [0, 0], end: [0, 0] } } };
}

/**
 * Indexes a project. Each frontend's files are extracted only when their shard is stale, so an
 * unchanged project does no extraction. The linked graph is rebuilt from the shards every run.
 */
export async function runIndex(opts: IndexOptions): Promise<IndexReport> {
  const started = Date.now();
  const root = resolve(opts.projectPath);
  if (!existsSync(root)) throw new Error(`project path does not exist: ${root}`);
  if (opts.keepSnapshots !== undefined && (!Number.isInteger(opts.keepSnapshots) || opts.keepSnapshots < 1)) {
    throw new Error(`keepSnapshots must be a whole number of 1 or more, got ${opts.keepSnapshots}`);
  }
  const keepSnapshots = opts.keepSnapshots ?? KEEP_SNAPSHOTS;
  const paths: ProjectPaths = projectPaths(root, opts.stateDir);
  mkdirSync(paths.shards, { recursive: true });
  mkdirSync(paths.snapshots, { recursive: true });

  const logs: string[] = [];
  const say = (line: string) => {
    logs.push(line);
    opts.onProgress?.(line);
  };
  // A throwing onPhase must never fail the run, so every call goes through here.
  const phase = (p: PhaseProgress) => {
    if (!opts.onPhase) return;
    try {
      opts.onPhase(p);
    } catch {
      // Ignored on purpose: progress reporting is best effort.
    }
  };

  const plugins = await loadPlugins({ ...opts, projectPath: root });
  for (const d of plugins.disabled) say(`plugin ${d.id} disabled: ${d.reason}`);
  const projectRoot: ProjectRoot = {
    path: root,
    name: basename(root),
    allowBuildTools: opts.allowBuildTools ?? false,
  };

  const previousTree = readJsonFile<TreeNode | undefined>(paths.treeFile, undefined);
  const previousStats = readJsonFile<StatCache>(paths.statCache, {});
  phase({ phase: "scan", label: "Scanning files" });
  const scan = scanProject(root, previousStats, opts.limits);
  const oversizeWarnings = 20;
  for (const s of scan.skipped.slice(0, oversizeWarnings)) {
    say(`warning: skipped ${s.file}: ${formatBytes(s.bytes)}, over the ${formatBytes(opts.limits?.maxFileBytes ?? 0)} per-file limit`);
  }
  if (scan.skipped.length > oversizeWarnings) say(`warning: ${scan.skipped.length - oversizeWarnings} more files skipped for size`);
  const changes = diffTrees(previousTree, scan.tree);
  const allFiles = [...scan.files.keys()];
  phase({ phase: "scan", label: "Scanning files", done: allFiles.length, total: allFiles.length });

  const prior: IndexState = loadState(paths);
  const state: IndexState = opts.full ? { ...prior, frontends: {} } : prior;

  const textCache = new Map<string, string>();
  const readText = async (rel: string): Promise<string> => {
    let text = textCache.get(rel);
    if (text === undefined) {
      text = readFileSync(join(root, rel), "utf8");
      textCache.set(rel, text);
    }
    return text;
  };

  const digestCache = new Map<string, string>();
  /** The digest a dependent sees for one file. Uses the dependent frontend's apiDigest when it has one. */
  const digestFor = async (frontend: Frontend, rel: string): Promise<string> => {
    if (!scan.files.has(rel)) return "missing";
    const cacheKey = `${frontend.id}\0${rel}`;
    const cached = digestCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const digest = frontend.apiDigest
      ? `api:${frontend.apiDigest(rel, await readText(rel))}`
      : `hash:${scan.files.get(rel)}`;
    digestCache.set(cacheKey, digest);
    return digest;
  };

  const depsCurrent = async (deps: Record<string, string>, frontend: Frontend): Promise<boolean> => {
    for (const [path, digest] of Object.entries(deps)) {
      if ((await digestFor(frontend, path)) !== digest) return false;
    }
    return true;
  };

  const extracted: { frontend: string; file: string }[] = [];
  const failed: { frontend: string; file: string; message: string }[] = [];
  const removed: { frontend: string; file: string }[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const frontendReports: { id: string; version: string; files: number }[] = [];
  const nextFrontends: Record<string, FrontendState> = {};
  const ran: { id: string; frontend: Frontend; files: string[] }[] = [];
  let reused = 0;
  let extractingFrontends = 0;

  for (const lf of plugins.frontends) {
    const { manifest, frontend } = lf;
    let detection: { reason: string } | null;
    try {
      detection = await frontend.detect(projectRoot);
    } catch (err) {
      skipped.push({ id: manifest.id, reason: `detect failed: ${errorText(err)}` });
      say(`${manifest.id}: detect failed, skipped`);
      continue;
    }
    if (!detection) {
      skipped.push({ id: manifest.id, reason: "not detected in this project" });
      continue;
    }

    const fileMatch = picomatch(manifest.files ?? manifest.detect ?? ["**/*"]);
    const inputGlobs = manifest.inputs ?? [];
    const inputMatch = inputGlobs.length > 0 ? picomatch(inputGlobs) : () => false;
    const files = allFiles.filter((f) => fileMatch(f));
    const inputFiles = allFiles.filter((f) => inputMatch(f));
    const listingGlobs = manifest.inputListing ?? [];
    const listingMatch = listingGlobs.length > 0 ? picomatch(listingGlobs) : () => false;
    const contents = inputFiles.map((p) => [p, scan.files.get(p)]);
    // Without inputListing the hash is the same as before, so existing shard keys do not change.
    const inputsHash =
      listingGlobs.length > 0
        ? sha256(canonicalJson({ contents, listing: allFiles.filter((f) => listingMatch(f)).sort() }))
        : sha256(canonicalJson(contents));

    const previous = state.frontends[manifest.id];
    const reusable = previous && previous.version === frontend.version && previous.inputsHash === inputsHash ? previous : undefined;
    const entries: Record<string, ShardEntry> = {};
    const toExtract: string[] = [];

    for (const f of files) {
      const key = shardKey({
        frontend: manifest.id,
        version: frontend.version,
        file: f,
        hash: scan.files.get(f),
        inputsHash,
      });
      const old = reusable?.files[f];
      if (
        old &&
        old.key === key &&
        existsSync(join(paths.shards, shardName(old.key))) &&
        (await depsCurrent(old.deps, frontend))
      ) {
        entries[f] = old;
        reused++;
      } else {
        toExtract.push(f);
      }
    }
    for (const f of Object.keys(previous?.files ?? {})) {
      if (!files.includes(f)) removed.push({ frontend: manifest.id, file: f });
    }

    if (toExtract.length > 0) {
      extractingFrontends++;
      say(`${manifest.id}: extracting ${toExtract.length} of ${files.length} files`);
      const batches = new Map<string, IRBatch>();
      const failures = new Map<string, string>();
      // Files that failed even when retried alone. They are finished, so they count toward done.
      const finalFailures = new Set<string>();
      const wanted = new Set(toExtract);
      const countDone = (): number => {
        let n = finalFailures.size;
        for (const f of batches.keys()) if (wanted.has(f)) n++;
        return n;
      };
      const emitExtract = (): void =>
        phase({
          phase: "extract",
          label: `Extracting · ${manifest.id}`,
          frontend: manifest.id,
          step: extractingFrontends,
          done: countDone(),
          total: toExtract.length,
        });
      emitExtract();
      // Runs the frontend over some files. A throw is recorded against the files it had not yet yielded.
      const runOver = async (targets: string[]): Promise<void> => {
        try {
          for await (const batch of frontend.extract({
            root: projectRoot,
            files: targets,
            listFiles: () => allFiles,
            readFile: readText,
            log: (m) => say(`${manifest.id}: ${m}`),
          })) {
            batches.set(batch.file, batch);
            emitExtract();
          }
        } catch (err) {
          const failure = errorText(err);
          say(`${manifest.id}: extraction failed: ${failure}`);
          for (const t of targets) if (!batches.has(t)) failures.set(t, failure);
        }
      };
      await runOver(toExtract);
      // A throw ends the frontend's generator, so the files after it were never tried. Retry each of
      // those alone, so one bad file cannot fail its neighbours.
      const retry = toExtract.filter((f) => failures.has(f) && !batches.has(f));
      failures.clear();
      for (const f of retry) {
        await runOver([f]);
        if (!batches.has(f)) finalFailures.add(f);
        emitExtract();
      }
      phase({
        phase: "extract",
        label: `Extracting · ${manifest.id}`,
        frontend: manifest.id,
        step: extractingFrontends,
        done: toExtract.length,
        total: toExtract.length,
      });

      for (const f of toExtract) {
        const batch = batches.get(f);
        const failure = failures.get(f);
        const records: IRRecord[] = batch ? [...batch.records] : [];
        if (!batch) {
          const message = failure ? `extraction failed: ${failure}` : "frontend produced no batch for this file";
          records.push(errorRecord(f, message));
          failed.push({ frontend: manifest.id, file: f, message });
        }
        const deps: Record<string, string> = {};
        const depPaths = [...new Set(batch?.dependsOn ?? [])].filter((d) => d !== f).sort();
        for (const d of depPaths) deps[d] = await digestFor(frontend, d);
        const key = shardKey({
          frontend: manifest.id,
          version: frontend.version,
          file: f,
          hash: scan.files.get(f),
          inputsHash,
        });
        writeShard(paths.shards, key, records);
        entries[f] = {
          key,
          deps,
          errors: records.filter((r) => "finding" in r && r.finding.severity === "error").length,
        };
        extracted.push({ frontend: manifest.id, file: f });
      }
    }

    nextFrontends[manifest.id] = { version: frontend.version, inputsHash, files: entries };
    frontendReports.push({ id: manifest.id, version: frontend.version, files: files.length });
    ran.push({ id: manifest.id, frontend, files });
  }

  // Shards no current entry refers to are deleted.
  const keep = new Set<string>();
  for (const st of Object.values(nextFrontends)) {
    for (const e of Object.values(st.files)) keep.add(shardName(e.key));
  }
  gcShards(paths.shards, keep);

  const shards: LinkShard[] = [];
  const coverageShards: CoverageShard[] = [];
  for (const { id, files } of ran) {
    const st = nextFrontends[id];
    for (const f of files) {
      const entry = st?.files[f];
      const records = entry ? (readShard(paths.shards, entry.key) ?? []) : [];
      shards.push({ frontend: id, file: f, records });
      const facets = new Map<string, { nodes: number; edges: number }>();
      let errors = 0;
      for (const r of records) {
        if ("node" in r) {
          const c = facets.get(r.node.facet) ?? { nodes: 0, edges: 0 };
          c.nodes++;
          facets.set(r.node.facet, c);
        } else if ("edge" in r) {
          const c = facets.get(r.edge.facet) ?? { nodes: 0, edges: 0 };
          c.edges++;
          facets.set(r.edge.facet, c);
        } else if (r.finding.severity === "error") {
          errors++;
        }
      }
      coverageShards.push({ frontend: id, file: f, facets, errors });
    }
  }

  phase({ phase: "link", label: "Linking" });
  const linked = await link({
    root: projectRoot,
    files: allFiles,
    shards,
    resolvers: plugins.resolvers.map((r) => ({ id: r.manifest.id, resolver: r.resolver, fallback: r.fallback })),
    narrowByBuildGraph: opts.narrowByBuildGraph,
    registry: plugins.registry,
  });
  if (linked.narrowed > 0) say(`linker: narrowed ${linked.narrowed} calls by build graph`);
  const text = serializeDocument(linked.doc);
  const validation = validateIR(text, plugins.registry, { closed: true });
  const problems = validation.errors.slice(0, 50).map((e) => (e.line ? `line ${e.line}: ${e.message}` : e.message));

  const id = snapshotId(text);
  const previousLatest = state.latest;
  let snapshotChanged = previousLatest !== id;
  if (!snapshotExists(paths, id)) writeSnapshot(paths, id, text);
  if (!state.snapshots.some((s) => s.id === id)) {
    state.snapshots.push({
      id,
      createdAt: new Date().toISOString(),
      nodes: linked.doc.nodes.length,
      edges: linked.doc.edges.length,
      findings: linked.doc.findings.length,
      ...(opts.commit !== undefined ? { commit: opts.commit } : {}),
    });
    while (state.snapshots.length > keepSnapshots) {
      const old = state.snapshots.shift();
      if (old && old.id !== id) {
        deleteSnapshot(paths, old.id);
        rmSync(analysisPath(paths, old.id), { force: true });
      }
    }
  } else if (opts.commit !== undefined) {
    const entry = state.snapshots.find((s) => s.id === id);
    if (entry) entry.commit = opts.commit;
  }

  // Lens settings live in the project's own .insight/lenses folder, so they follow the same switch as its plugins.
  const configs: Record<string, unknown> = {};
  if (opts.projectPlugins !== false) {
    for (const l of plugins.lenses) {
      const cfg = readJsonFile<unknown>(join(paths.lensConfigs, `${l.lens.id}.json`), undefined);
      if (cfg !== undefined) configs[l.lens.id] = cfg;
    }
  }
  const lensLabel = "Running lenses";
  phase({ phase: "analyze", label: lensLabel, done: 0, total: plugins.lenses.length });
  const tables = buildTables(linked.doc, plugins.registry);
  const analysis = await runAnalysis({
    doc: linked.doc,
    registry: plugins.registry,
    root: projectRoot,
    snapshot: id,
    lenses: plugins.lenses,
    configs,
    previous: previousLatest ? readAnalysis(paths, previousLatest) : undefined,
    onLens: (i, n) => phase({ phase: "analyze", label: lensLabel, done: i, total: n }),
    tables,
    view: opts.analysisView,
    frontends: ran.map((r) => ({
      id: r.id,
      files: r.files,
      provides: [...r.frontend.provides],
      capabilities: plugins.frontends.find((f) => f.manifest.id === r.id)?.manifest.capabilities,
    })),
  });
  writeAnalysis(paths, analysis);
  if (opts.writeFeatureTables !== false) {
    writeFeatures(paths.features, id, tables);
    pruneFeatures(paths.features, state.snapshots.map((s) => s.id), {
      isLive: (s) => snapshotExists(paths, s),
      graceMs: PRUNE_GRACE_MS,
    });
  }
  for (const r of analysis.lenses) {
    if (r.status !== "ok") say(`lens ${r.id}: ${r.reason ?? r.status}`);
  }
  state.latest = id;

  phase({ phase: "save", label: "Saving" });
  // index.sqlite is a derived file from older versions. Remove it so no misleading artefact is left behind.
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    rmSync(join(paths.state, `index.sqlite${suffix}`), { force: true });
  }

  state.frontends = nextFrontends;
  saveState(paths, state);
  writeFileAtomic(paths.treeFile, JSON.stringify(scan.tree));
  writeFileAtomic(paths.statCache, JSON.stringify(scan.stats));

  const coverage = computeCoverage({
    facets: CORE_FACETS,
    frontends: ran.map((r) => ({ id: r.id, provides: [...r.frontend.provides] })),
    shards: coverageShards,
    coreFiles: allFiles.length,
  });

  say(
    extracted.length === 0
      ? "no changes: nothing extracted"
      : `extracted ${extracted.length} file(s), reused ${reused}`,
  );

  return {
    projectPath: root,
    durationMs: Date.now() - started,
    snapshot: id,
    snapshotChanged,
    nodes: linked.doc.nodes.length,
    edges: linked.doc.edges.length,
    findings: linked.doc.findings.length,
    resolved: linked.resolved,
    unresolved: linked.unresolved,
    narrowed: linked.narrowed,
    frontends: frontendReports,
    skipped,
    disabled: plugins.disabled,
    extracted,
    reused,
    failed,
    removed,
    changes,
    rehashed: scan.rehashed,
    coverage,
    problems,
    logs,
    lenses: analysis.lenses.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      ...(r.reason !== undefined ? { reason: r.reason } : {}),
      reused: r.reused,
      findings: r.result?.findings.length ?? 0,
      ...(notAnalysedOf(r.coverage, r.facetGaps).length > 0 ? { notAnalysed: notAnalysedOf(r.coverage, r.facetGaps) } : {}),
    })),
  };
}

