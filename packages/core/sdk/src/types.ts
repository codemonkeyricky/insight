import type { Diagnostic } from "@insight/ir";
import type { IRRecord, IRFinding, KindDefinition, UnresolvedRef, NodeId, FacetId, Provenance } from "@insight/ir";

export type { Provenance, KindDefinition, IRRecord, NodeId, FacetId };

/** A project as the pipeline sees it. */
export interface ProjectRoot {
  /** Absolute path of the project folder. */
  path: string;
  name: string;
  /** Whether build tools (bazel, cmake) may be run. Off by default. */
  allowBuildTools: boolean;
}

/** Returned by Frontend.detect when the frontend applies to a project. */
export interface Detection {
  reason: string;
}

/** One batch of IR, emitted for one project-relative file. */
export interface IRBatch {
  file: string;
  records: IRRecord[];
  /**
   * Other project files this batch's facts were derived from, such as the file that declares a
   * type a call was resolved against. Changing one of them re-extracts this batch.
   */
  dependsOn?: string[];
}

export interface ExtractContext {
  root: ProjectRoot;
  /** Project-relative, POSIX-style paths to extract. One IRBatch is due for each. */
  files: string[];
  /** Every project file, relative and sorted. Useful for resolving names. */
  listFiles(): string[];
  readFile(relPath: string): Promise<string>;
  /** Emits a diagnostic into the run log. */
  log(message: string): void;
}

/**
 * A frontend turns one language or build system into IR. It declares the facets it fills,
 * and it never imports a lens.
 */
export interface Frontend {
  id: string;
  version: string;
  provides: FacetId[];
  defines?: KindDefinition[];
  detect(root: ProjectRoot): Promise<Detection | null>;
  extract(ctx: ExtractContext): AsyncIterable<IRBatch>;
  /**
   * Optional. A digest of the part of a file that other files can see (its API), computed from
   * the text alone. When a dependency changes but its digest does not, dependents keep their shards.
   * Without it the file's content hash is used.
   */
  apiDigest?(relPath: string, text: string): string;
}

export type Confidence = "exact" | "inferred" | "heuristic";

export interface ResolveContext {
  root: ProjectRoot;
  /** Project-relative path of the file that holds the unresolved reference. */
  fromFile: string;
  /** The attributes of the edge that holds the reference (for an include, `system` is true for `<...>`). */
  attrs?: Readonly<Record<string, unknown>>;
  hasFile(relPath: string): boolean;
  /** True when a node with this id exists in the linked IR. */
  hasNode(id: NodeId): boolean;
  /** Nodes of the linked IR whose kind and name match. Optional, so callers that do not provide it stay valid. */
  findNodes?(q: { kind: string; name: string }): NodeId[];
  listFiles(): string[];
  /**
   * A map that lives exactly one link run: the linker creates it fresh for each run and passes the same map to every
   * resolve call of that run, so a plugin may memoize anything derived from the files there (a parsed build model, for
   * example). Keys are shared by all resolvers, so prefix them with the plugin id (`"frontend-bazel:model"`). Absent
   * when a caller resolves outside a link run, so a plugin must still work without it.
   */
  runCache?: Map<string, unknown>;
}

export interface ResolveAnswer {
  /** Node IDs the reference points at. More than one means the answer is a candidate set. */
  targets: NodeId[];
  confidence: Confidence;
  note?: string;
}

/** Settles a reference another plugin left open, by scheme and priority. */
export interface Resolver {
  scheme: string;
  /** Higher runs first. */
  priority: number;
  resolve(ref: UnresolvedRef["unresolved"], ctx: ResolveContext): Promise<ResolveAnswer | null>;
}

export type LensFinding = Omit<IRFinding, "provenance"> & { lens: string; id: string };

export interface GraphView {
  type: "graph";
  id: string;
  title: string;
  nodes: { id: string; label: string; group?: string; span?: { file: string; start: [number, number]; end: [number, number] } }[];
  edges: { from: string; to: string; kind: string; label?: string; confidence?: Confidence; span?: { file: string; start: [number, number]; end: [number, number] } }[];
}

export interface TableView {
  type: "table";
  id: string;
  title: string;
  columns: string[];
  rows: (string | number | boolean | null)[][];
  /** One per row: a source link for that row. */
  spans?: (ViewSpan | null)[];
}

/** A source range: file path plus [line, column] start and end. */
export type ViewSpan = { file: string; start: [number, number]; end: [number, number] };

export interface StateMachineState {
  id: string;
  label: string;
  kind: "initial" | "any" | "state" | "unentered";
  span?: ViewSpan;
}

export interface StateMachineTransition {
  id: string;
  from: string;
  to: string;
  label?: string;
  confidence: Confidence;
  sites: { span?: ViewSpan; fn?: string; guard?: string; confidence?: Confidence }[];
}

/** A finite state holder drawn as a state diagram: states are its values, transitions are its writes. */
export interface StateMachineView {
  type: "state-machine";
  id: string;
  title: string;
  holder: { id: string; name: string; file?: string; domainKind: "enum" | "union" | "open"; span?: ViewSpan };
  states: StateMachineState[];
  transitions: StateMachineTransition[];
  notes?: string[];
}

/** A node of a tree view. `kind` picks the badge the web app draws (process, thread, coroutine, module, function, ...). */
export interface TreeNode {
  label: string;
  kind?: string;
  /** A short second line: counts, the API used, and so on. */
  detail?: string;
  span?: { file: string; start: [number, number]; end: [number, number] };
  children?: TreeNode[];
}

export interface TreeView {
  type: "tree";
  id: string;
  title: string;
  root: TreeNode;
}

/** One field of a schema-diagram card. `ref` names the entity the field points at. */
export interface SchemaField {
  name: string;
  type: string;
  required: boolean;
  values?: string[];
  ref?: string;
  description?: string;
}

/** One card of a schema diagram: a record, a node kind or an edge kind. */
export interface SchemaEntity {
  id: string;
  label: string;
  group: string;
  role: "record" | "node-kind" | "edge-kind";
  extends?: string;
  description?: string;
  /** A short extra line shown at the foot of the card, e.g. "validated by: 14 files". */
  note?: string;
  span?: ViewSpan;
  fields: SchemaField[];
}

/** An entity-relationship style diagram: cards with fields, grouped in frames, joined by ref and extends links. */
export interface SchemaDiagramView {
  type: "schema-diagram";
  id: string;
  title: string;
  groups: { id: string; label: string }[];
  entities: SchemaEntity[];
  links: { from: string; field?: string; to: string; kind: "ref" | "extends" }[];
}

export type LensView = GraphView | TableView | TreeView | StateMachineView | SchemaDiagramView;

export interface LensResult {
  findings: LensFinding[];
  views: LensView[];
  metrics: Record<string, number>;
}

export interface LensContext {
  root: ProjectRoot;
  /**
   * The scope the lens runs on: a file or folder path, or "" for the whole project. Undefined for
   * the project-level pass. The view then holds only that scope's IR, plus external stubs.
   */
  scope?: string;
  /** The lens's own settings, read from .insight/lenses/<id>.json in the project. Undefined when none. */
  config?: unknown;
  /** The result this lens produced last time, if any. */
  previous?: LensResult;
  /** A result from another lens that ran earlier in this pass (see Lens.after). */
  resultOf(lensId: string): LensResult | undefined;
}

/** Analyses the IR. It sees only IRView, never parser objects. */
export interface Lens {
  id: string;
  title: string;
  /** Hard needs. Without them the lens is skipped and marked unavailable. */
  requires: FacetId[];
  optional?: FacetId[];
  /** Capability features the lens needs; see LensCoverage. */
  needs?: readonly string[];
  /** Capability features the lens uses when present. */
  uses?: readonly string[];
  after?: string[];
  run(ir: import("./irview.js").IRView, ctx: LensContext): Promise<LensResult>;
}

export type CapabilityLevel = "full" | "partial" | "none" | "n/a";

export type LensCoverage = { frontend: string; feature: string; level: CapabilityLevel; note?: string };

export type { Diagnostic };
