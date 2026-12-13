import { join } from "node:path";
import type { IRDocument, IREdge, IRNode, KindRegistry } from "@insight/ir";
import {
  IRView,
  RestrictedIRView,
  type Lens,
  type LensCoverage,
  type LensFinding,
  type LensResult,
  type ProjectRoot,
} from "@insight/sdk";
import type { LoadedLens } from "./loader.js";
import { canonicalJson, readJsonFile, sha256, writeFileAtomic } from "./util.js";
import type { ProjectPaths } from "./paths.js";
import { coverageFor, requiredFacetGaps, type CoverageFrontend, type NotAnalysed } from "./capabilities.js";
import { buildTables, rootOfTableId, tableIdOf, tablesToDoc, type FeatureTable } from "./features/tables.js";

export const ANALYSIS_SCHEMA = 1;

/** What lenses read. "tables" gives each lens only the features it declared; "legacy" gives it the whole document. */
export type AnalysisView = "tables" | "legacy";

export type LensStatus = "ok" | "unavailable" | "error";

export interface LensRecord {
  id: string;
  title: string;
  status: LensStatus;
  /** Why the lens is unavailable or failed. */
  reason?: string;
  /** True when the result is the previous one, because the lens's inputs did not change. */
  reused: boolean;
  /** Hash of the facets the lens reads, its settings and its version. */
  inputsHash: string;
  /** How well each frontend covers the lens's needs and uses. Set for lenses that declare needs. */
  coverage?: LensCoverage[];
  /** "<facet> not analysed" for each code frontend that lacks one of the lens's requires. Set for lenses that ran. */
  facetGaps?: NotAnalysed[];
  result?: LensResult;
}

/** The lens results for one snapshot. Stored as .insight/analysis/<snapshot>.json. */
export interface AnalysisFile {
  schema: typeof ANALYSIS_SCHEMA;
  snapshot: string;
  lenses: LensRecord[];
}

export interface AnalyzeInput {
  doc: IRDocument;
  registry: KindRegistry;
  root: ProjectRoot;
  snapshot: string;
  lenses: LoadedLens[];
  /** Settings per lens id, from .insight/lenses/<id>.json. */
  configs: Record<string, unknown>;
  /** The analysis of the previous snapshot, used to keep results whose inputs did not change. */
  previous?: AnalysisFile;
  /** Called before each lens is considered, with its 0-based position in run order and the lens count. */
  onLens?: (i: number, n: number, id: string) => void;
  /** Feature tables of `doc`, when the caller already built them. Built here otherwise. */
  tables?: FeatureTable[];
  /** Which view lenses read. Defaults to "tables". */
  view?: AnalysisView;
  /** The frontends that ran, for each lens's coverage. Without it, coverage is not attached. */
  frontends?: CoverageFrontend[];
}

export function analysisPath(paths: ProjectPaths, snapshot: string): string {
  return join(paths.analysis, `${snapshot}.json`);
}

export function readAnalysis(paths: ProjectPaths, snapshot: string): AnalysisFile | undefined {
  const file = readJsonFile<AnalysisFile | undefined>(analysisPath(paths, snapshot), undefined);
  return file && file.schema === ANALYSIS_SCHEMA ? file : undefined;
}

export function writeAnalysis(paths: ProjectPaths, file: AnalysisFile): void {
  writeFileAtomic(analysisPath(paths, file.snapshot), JSON.stringify(file));
}

/** Lenses in an order where each runs after the lenses it names in `after` that are present. */
export function orderLenses(lenses: LoadedLens[]): LoadedLens[] {
  const byId = new Map(lenses.map((l) => [l.lens.id, l]));
  const done = new Set<string>();
  const out: LoadedLens[] = [];
  const visit = (l: LoadedLens, stack: string[]) => {
    if (done.has(l.lens.id)) return;
    if (stack.includes(l.lens.id)) throw new Error(`lens cycle: ${[...stack, l.lens.id].join(" -> ")}`);
    for (const dep of l.lens.after ?? []) {
      const d = byId.get(dep);
      if (d) visit(d, [...stack, l.lens.id]);
    }
    done.add(l.lens.id);
    out.push(l);
  };
  for (const l of lenses) visit(l, []);
  return out;
}

/** The facets a lens reads, and the IR records in them. Findings are not inputs. */
export function inputsFor(lens: Lens, doc: IRDocument): { facets: string[]; nodes: unknown[]; edges: unknown[] } {
  const facets = [...new Set([...lens.requires, ...(lens.optional ?? [])])].sort();
  const set = new Set(facets);
  return {
    facets,
    nodes: doc.nodes.filter((n) => set.has(n.facet)),
    edges: doc.edges.filter((e) => set.has(e.facet)),
  };
}

/**
 * Runs every lens against one snapshot. A lens whose required facets are missing is recorded as
 * unavailable. A lens whose inputs match the previous snapshot keeps its previous result.
 */
export async function runAnalysis(input: AnalyzeInput): Promise<AnalysisFile> {
  const legacy = input.view === "legacy";
  // The legacy path keeps one IRView over the whole document. The table path builds the tables once.
  const full = legacy
    ? new IRView({ nodes: input.doc.nodes, edges: input.doc.edges, findings: input.doc.findings, registry: input.registry })
    : undefined;
  const tables = legacy ? [] : (input.tables ?? buildTables(input.doc, input.registry));
  const present = full ? full.facets() : presentFacets(tables);
  const rowsByTables = new Map<string, { nodes: IRNode[]; edges: IREdge[] }>();
  const results = new Map<string, LensResult>();
  const records: LensRecord[] = [];

  const ordered = orderLenses(input.lenses);
  for (const [i, { lens, manifest }] of ordered.entries()) {
    input.onLens?.(i, ordered.length, lens.id);
    const config = input.configs[lens.id];
    const coverage = input.frontends === undefined ? undefined : coverageFor(lens, input.frontends);
    const facetGaps = input.frontends === undefined ? undefined : requiredFacetGaps(lens.requires, input.frontends);
    let inputsHash: string;
    let declared: FeatureTable[] = [];
    if (legacy) {
      const inputs = inputsFor(lens, input.doc);
      inputsHash = sha256(canonicalJson({ id: lens.id, version: manifest.version, config: config ?? null, ...inputs }));
    } else {
      declared = declaredTables(lens, tables);
      inputsHash = lensInputsHash(lens, manifest.version, config, declared);
    }
    const previousRecord = input.previous?.lenses.find((r) => r.id === lens.id);
    const missing = lens.requires.filter((f) => !present.has(f));
    if (missing.length > 0) {
      records.push({
        id: lens.id,
        title: lens.title,
        status: "unavailable",
        reason: `unavailable: no frontend provides ${missing.join(", ")}`,
        reused: false,
        inputsHash,
        coverage,
      });
      continue;
    }
    if (previousRecord?.status === "ok" && previousRecord.inputsHash === inputsHash && previousRecord.result) {
      results.set(lens.id, previousRecord.result);
      records.push({ ...previousRecord, reused: true, coverage, facetGaps });
      continue;
    }
    try {
      const view = full ?? restrictedView(lens, declared, input.doc, input.registry, rowsByTables);
      const raw = await lens.run(view, {
        root: input.root,
        config,
        previous: previousRecord?.status === "ok" ? previousRecord.result : undefined,
        resultOf: (other) => results.get(other),
      });
      const result = normalize(lens.id, raw);
      results.set(lens.id, result);
      records.push({ id: lens.id, title: lens.title, status: "ok", reused: false, inputsHash, result, coverage, facetGaps });
    } catch (err) {
      records.push({
        id: lens.id,
        title: lens.title,
        status: "error",
        reason: (err as Error).message,
        reused: false,
        inputsHash,
        coverage,
        facetGaps,
      });
    }
  }
  return { schema: ANALYSIS_SCHEMA, snapshot: input.snapshot, lenses: records };
}

/** The facets that have at least one node or edge: the facets of the node and edge tables. */
function presentFacets(tables: readonly FeatureTable[]): Set<string> {
  return new Set(tables.filter((t) => t.on !== "finding").map((t) => t.facet));
}

/**
 * The tables a lens declared. A lens with `needs` declares its needs and uses (root kinds); any other lens
 * declares the tables of its facets, requires and optional. Finding tables are never selected: findings are
 * always visible to a lens.
 */
export function declaredTables(lens: Lens, tables: readonly FeatureTable[]): FeatureTable[] {
  const selectable = tables.filter((t) => t.on !== "finding");
  if (lens.needs !== undefined) {
    // needs and uses name root kinds. A root split into several tables selects all of them.
    const roots = new Set([...lens.needs, ...(lens.uses ?? [])]);
    return selectable.filter((t) => roots.has(rootOfTableId(t.id)));
  }
  const facets = new Set([...lens.requires, ...(lens.optional ?? [])]);
  return selectable.filter((t) => facets.has(t.facet));
}

/** A lens run's cache key over tables. `scope` is set only for scoped runs, so project-level keys are unchanged. */
export function lensInputsHash(lens: Lens, version: string, config: unknown, declared: readonly FeatureTable[], scope?: string): string {
  return sha256(canonicalJson({ id: lens.id, version, config: config ?? null, tables: declared.map((t) => [t.id, t.hash]), ...(scope !== undefined ? { scope } : {}) }));
}

/**
 * What a lens may query, taken from the registry rather than from the tables present. A lens with `needs` gets
 * exactly needs ∪ uses (root kinds, present or not) and their facets. Any other lens gets every root kind whose
 * facet is in requires ∪ optional. A declared kind with no rows is allowed and returns nothing.
 */
export function declaredFeatures(lens: Lens, registry: KindRegistry): { kinds: string[]; facets: string[] } {
  const entries = registry.list().map((k) => ({ facet: k.facet, root: tableIdOf(k.kind, registry) }));
  if (lens.needs !== undefined) {
    const kinds = new Set([...lens.needs, ...(lens.uses ?? [])]);
    return {
      kinds: [...kinds],
      facets: [...new Set(entries.filter((e) => kinds.has(e.root)).map((e) => e.facet))],
    };
  }
  const facets = new Set([...lens.requires, ...(lens.optional ?? [])]);
  return {
    kinds: [...new Set(entries.filter((e) => facets.has(e.facet)).map((e) => e.root))],
    facets: [...facets],
  };
}

/**
 * A RestrictedIRView for a lens over its declared tables, plus every finding. The row arrays are shared through
 * `rowsByTables`, keyed by the declared table ids, so lenses with the same tables build them once.
 */
export function restrictedView(
  lens: Lens,
  declared: readonly FeatureTable[],
  doc: IRDocument,
  registry: KindRegistry,
  rowsByTables: Map<string, { nodes: IRNode[]; edges: IREdge[] }> = new Map(),
): RestrictedIRView {
  const key = declared.map((t) => t.id).join("\n");
  let rows = rowsByTables.get(key);
  if (rows === undefined) {
    const built = tablesToDoc(declared);
    rows = { nodes: built.nodes, edges: built.edges };
    rowsByTables.set(key, rows);
  }
  const { kinds: allowedKinds, facets: allowedFacets } = declaredFeatures(lens, registry);
  return new RestrictedIRView({
    nodes: rows.nodes,
    edges: rows.edges,
    findings: doc.findings,
    registry,
    allowedKinds,
    allowedFacets,
    lensId: lens.id,
  });
}

/** A lens's restricted view over the tables of a whole document, for runs that do not share the analysis' tables. */
export function restrictedViewOf(lens: Lens, doc: IRDocument, registry: KindRegistry): RestrictedIRView {
  const tables = buildTables(doc, registry);
  return restrictedView(lens, declaredTables(lens, tables), doc, registry);
}

/** Gives every lens finding its lens id and an id that is unique within the result. */
export function normalize(lensId: string, result: LensResult): LensResult {
  const seen = new Set<string>();
  const findings: LensFinding[] = result.findings.map((f, i) => {
    let id = f.id && f.id.length > 0 ? f.id : `${lensId}:${i}`;
    while (seen.has(id)) id = `${id}#${i}`;
    seen.add(id);
    return { ...f, lens: lensId, id };
  });
  return { findings, views: result.views, metrics: result.metrics };
}
