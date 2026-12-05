// The static builds have no server. This module answers the same calls as `api` from the JSON files an export wrote:
// the demo (scripts/capture-demo.mjs, into /demo/: one fixed project) and each hosted index (apps/export, under the
// storage base). makeStaticApi takes where a project's files live; the demo and hostedApi.ts each supply one.
import { ApiError } from "./apiError";
import type {
  ArchModel,
  ExecFunctionRef,
  ExecModel,
  FileEntry,
  FileFlow,
  FileFlowSummary,
  FileSymbol,
  FileView,
  FindingRow,
  NodeFacts,
  Overview,
  Project,
  ScopeFlow,
  SourceSlice,
} from "./api";
import type { CallerOptions, PipelineModel, ProjectModel, SerializedModel, SystemModel, TierModel } from "@insight/model";
import { buildFileFlow, calleeMapFromNodes, couplingIndex, type CouplingIndex } from "@insight/flow";
import type { FlowFocus } from "./zoom/detailPref";
import { callerGraphFor, pipelineFor, refsFor, scopeCallersFor, scopeExecFor, scopeFlowFor, stagesFor, systemFor, tiersFor, type CallerGraphPayload, type ScopeRefsPayload, type StagesPayload } from "./model/payloads";
import { models } from "./model/store";
import { scopeKey, scopeProblem } from "./scopeKey";

interface RawNode {
  id: string;
  kind: string;
  facet: string;
  parent?: string;
  span?: NodeFacts["node"]["span"];
  attrs: Record<string, unknown>;
}
type RawEdge = NodeFacts["outgoing"][number] & { facet?: string; attrs?: unknown };
interface Graph {
  snapshot: string;
  nodes: RawNode[];
  edges: RawEdge[];
  incoming: Record<string, number[]>;
}
export interface DemoMeta {
  capturedAt: string;
  commit: string;
  nodes: number;
  edges: number;
  files: number;
}

/** Options of one static project source. Every field is optional: the demo uses the defaults. */
export interface StaticOptions {
  /** The text of one source file of a project, or undefined when the project does not hold it. Default: the demo's sources.json. */
  sourceFor?: (projectId: string, path: string) => Promise<string | undefined>;
  /** The project as the page shows it, from the export's project.json. Default: the project as exported. */
  identify?: (projectId: string, project: Project) => Project;
  /** The message a write gets. */
  readOnlyMessage?: string;
}

const DEMO_BASE = `${import.meta.env.BASE_URL}demo/`.replace(/\/{2,}/g, "/");
const DEMO_READ_ONLY = "This is a read-only demo. Run Insight locally to add projects and re-index.";

/** One cache for every base, so keys carry the base and no two projects share an entry. */
const cache = new Map<string, Promise<unknown>>();

/**
 * A base that names a saved index in the browser's store rather than a URL: "saved:<project id>/". The hosted build gives
 * these for the indexes it keeps in IndexedDB; the demo never does.
 */
export const SAVED_PREFIX = "saved:";

let savedFileReader: ((id: string, name: string) => Promise<string | undefined>) | undefined;

/** Hosted only: reads one file of a saved index as text, or undefined when the index or the file is not there. */
export function setSavedFileReader(reader: ((id: string, name: string) => Promise<string | undefined>) | undefined): void {
  savedFileReader = reader;
}

async function loadSaved<T>(base: string, name: string): Promise<T> {
  const id = base.slice(SAVED_PREFIX.length).replace(/\/$/, "");
  const text = savedFileReader ? await savedFileReader(id, name) : undefined;
  if (text === undefined) throw new ApiError(404, `project data ${name} is missing (404)`);
  return JSON.parse(text) as T;
}

/** A JSON file under a base URL (or a saved index). A failed load is not kept, so a retry can succeed. */
function loadFrom<T>(base: string, name: string): Promise<T> {
  const key = base + name;
  let hit = cache.get(key) as Promise<T> | undefined;
  if (!hit) {
    hit = base.startsWith(SAVED_PREFIX)
      ? loadSaved<T>(base, name)
      : fetch(key).then((res) => {
          // A host that answers an unknown path with its HTML page has no such file, the same as a 404.
          const isPage = (res.headers.get("content-type") ?? "").includes("text/html");
          const status = !res.ok ? res.status : isPage ? 404 : 200;
          if (status !== 200) throw new ApiError(status, `project data ${name} is missing (${status})`);
          return res.json() as Promise<T>;
        });
    cache.set(key, hit);
    hit.catch(() => cache.delete(key));
  }
  return hit;
}

/** The recorded graph of a project, indexed for node lookups. */
interface GraphIndex {
  byId: Map<string, RawNode>;
  children: Map<string, string[]>;
  outgoing: Map<string, number[]>;
}

/**
 * The read-only API over one static export per project. `baseFor` names a project's files as a URL base ending in "/", either
 * at once or after a wait (a private project's base is found after its access is checked). A throw from it is a failed read, as a rejection is.
 */
export function makeStaticApi(baseFor: (projectId: string) => string | Promise<string>, opts: StaticOptions = {}) {
  const baseOf = (projectId: string): Promise<string> => new Promise<string>((resolve) => resolve(baseFor(projectId)));
  const load = <T>(projectId: string, name: string): Promise<T> => baseOf(projectId).then((base) => loadFrom<T>(base, name));
  const readOnly = (): never => {
    throw new ApiError(405, opts.readOnlyMessage ?? DEMO_READ_ONLY);
  };
  const sourceFor = opts.sourceFor ?? ((projectId: string, path: string) => load<Record<string, string>>(projectId, "sources.json").then((m) => m[path]));

  const graphIndexes = new Map<string, Promise<{ graph: Graph; index: GraphIndex }>>();
  /** The project-wide coupling index, built once per graph (the same key loadGraph caches by). */
  const couplingIndexes = new Map<string, CouplingIndex>();
  const couplingOf = async (projectId: string, graph: Graph): Promise<CouplingIndex> => {
    const base = await baseOf(projectId);
    const key = `${base}|${graph.snapshot}`;
    const hit = couplingIndexes.get(key);
    if (hit) return hit;
    type IndexInput = Parameters<typeof couplingIndex>;
    const index = couplingIndex(graph.nodes as unknown as IndexInput[0], graph.edges as unknown as IndexInput[1]);
    couplingIndexes.set(key, index);
    if (couplingIndexes.size > 4) couplingIndexes.delete(couplingIndexes.keys().next().value as string);
    return index;
  };
  const loadGraph = async (projectId: string) => {
    const base = await baseOf(projectId);
    let hit = graphIndexes.get(base);
    if (!hit) {
      hit = loadFrom<Graph>(base, "graph.json").then((graph) => {
        const byId = new Map(graph.nodes.map((n) => [n.id, n]));
        const children = new Map<string, string[]>();
        for (const n of graph.nodes) {
          if (n.parent === undefined) continue;
          const list = children.get(n.parent);
          if (list) list.push(n.id);
          else children.set(n.parent, [n.id]);
        }
        const outgoing = new Map<string, number[]>();
        graph.edges.forEach((e, i) => {
          const list = outgoing.get(e.from);
          if (list) list.push(i);
          else outgoing.set(e.from, [i]);
        });
        return { graph, index: { byId, children, outgoing } };
      });
      graphIndexes.set(base, hit);
      hit.catch(() => graphIndexes.delete(base));
    }
    return hit;
  };

  /** A file of one scope, or undefined when the export did not write it. */
  const scopeFile = <T>(projectId: string, scope: string, name: string): Promise<T | undefined> =>
    load<T>(projectId, `scope/${scopeKey(scope)}/${name}`).catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 404) return undefined;
      throw e;
    });

  /** The project's project.json, as the page shows it. */
  async function checkProject(id: string): Promise<{ project: Project; overview: Overview }> {
    const data = await load<{ project: Project; overview: Overview }>(id, "project.json");
    if (!opts.identify) return data;
    const project = opts.identify(id, data.project);
    return { project, overview: { ...data.overview, project } };
  }

  /** The text of a source file, or the 404 a file the project does not hold gets. */
  async function sourceText(id: string, path: string): Promise<string> {
    const text = await sourceFor(id, path);
    if (text === undefined) throw new ApiError(404, `${path} is not part of this project's data`);
    return text;
  }

  /**
   * The architecture of a project with no package.json files, as archModel answers it. The layers are the lens
   * package's DEFAULT_LAYERS, written out here so the web build does not import that package at run time.
   */
  const EMPTY_ARCH: ArchModel = { layers: ["project", "frontend", "ir", "lens", "app"], packages: [], edges: [], unresolved: [], externals: [], externalPackages: [], violations: [], files: [], fileImports: [] };

  /** The project's model, loaded once. Scope flows and exec models are computed from it, as the server computes them. */
  const modelOf = async (id: string) => {
    const base = await baseOf(id);
    return models.get(`static:${base}`, () => loadFrom<SerializedModel>(base, "model.json"));
  };

  return {
    project: async (id: string) => (await checkProject(id)).project,
    overview: async (id: string, snapshot?: string): Promise<Overview> => {
      const { overview } = await checkProject(id);
      if (snapshot !== undefined && snapshot !== overview.snapshot?.id) throw new ApiError(404, `unknown snapshot ${snapshot}`);
      return overview;
    },
    add: async (_body: { path?: string; url?: string; name?: string; allowBuildTools: boolean }): Promise<Project> => readOnly(),
    remove: async (_id: string): Promise<void> => readOnly(),
    reindex: async (_id: string, _full = false): Promise<{ result: string }> => readOnly(),
    findings: async (id: string, filter: { lens?: string; severity?: string; snapshot?: string } = {}): Promise<FindingRow[]> => {
      await checkProject(id);
      return (await load<FindingRow[]>(id, "findings.json")).filter(
        (f) => (filter.lens === undefined || f.lens === filter.lens) && (filter.severity === undefined || f.severity === filter.severity),
      );
    },
    source: async (id: string, file: string, start: number, end: number, context = 3): Promise<SourceSlice> => {
      await checkProject(id);
      const text = await sourceText(id, file);
      const all = text.split("\n");
      const lo = Math.max(1, Math.min(start, end) - Math.max(0, context));
      const hi = Math.min(all.length, Math.max(start, end) + Math.max(0, context));
      return {
        file,
        firstLine: lo,
        lines: all.slice(lo - 1, hi).map((l) => l.replace(/\r$/, "")),
        highlight: { start: Math.min(start, end), end: Math.max(start, end) },
        totalLines: all.length,
      };
    },
    node: async (id: string, nodeId: string): Promise<NodeFacts> => {
      await checkProject(id);
      const { graph, index } = await loadGraph(id);
      const node = index.byId.get(nodeId);
      if (!node) throw new ApiError(404, `no node ${nodeId}`);
      const ancestors: { id: string; kind: string }[] = [];
      for (let cur = node.parent === undefined ? undefined : index.byId.get(node.parent); cur; cur = cur.parent === undefined ? undefined : index.byId.get(cur.parent)) {
        ancestors.push(cur);
      }
      return {
        snapshot: graph.snapshot,
        node,
        ancestors,
        children: (index.children.get(nodeId) ?? []).flatMap((c) => index.byId.get(c) ?? []),
        outgoing: (index.outgoing.get(nodeId) ?? []).map((i) => graph.edges[i] as RawEdge),
        incoming: (graph.incoming[nodeId] ?? []).map((i) => graph.edges[i] as RawEdge),
      };
    },
    files: async (id: string, _snapshot?: string): Promise<FileEntry[]> => {
      await checkProject(id);
      return load<FileEntry[]>(id, "files.json");
    },
    file: async (id: string, path: string, _snapshot?: string): Promise<FileView> => {
      await checkProject(id);
      const text = await sourceText(id, path);
      const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
      if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
      const { graph } = await loadGraph(id);
      const symbols: FileSymbol[] = [];
      for (const n of graph.nodes) {
        if ((n.kind !== "structure.function" && n.kind !== "structure.type") || n.span?.file !== path) continue;
        symbols.push({ id: n.id, kind: n.kind, name: String(n.attrs.qualifiedName ?? n.attrs.name ?? n.id), span: n.span });
      }
      symbols.sort((a, b) => a.span.start[0] - b.span.start[0] || a.span.start[1] - b.span.start[1]);
      const findings = (await load<FindingRow[]>(id, "findings.json")).filter((f) => f.span?.file === path);
      const entry = (await load<FileEntry[]>(id, "files.json")).find((f) => f.path === path);
      return {
        snapshot: graph.snapshot,
        file: path,
        lines,
        totalLines: lines.length,
        size: new TextEncoder().encode(text).length,
        ...(entry?.language ? { language: entry.language } : {}),
        symbols,
        findings,
      };
    },
    /**
     * A file's function charts, laid out from the project's graph the way the live server lays them out (its fileFlow). The
     * export has no flow/* files (the spec computes flow layouts in the client), so this reads the graph, not a file.
     */
    flow: async (id: string, path: string, focus: FlowFocus = "all"): Promise<FileFlow> => {
      await checkProject(id);
      const { graph } = await loadGraph(id);
      const nodes = graph.nodes.filter((n) => n.span?.file === path);
      const edges = graph.edges.filter((e) => e.span?.file === path);
      type FlowInput = Parameters<typeof buildFileFlow>;
      const index = await couplingOf(id, graph);
      // The inter-module focus replaces the coupling chart, never stacks it (see server fileFlow). Its call targets are read
      // from the graph's nodes, which is cheaper than the index's callee map.
      const fileNodes = nodes as unknown as FlowInput[1];
      const fileEdges = edges as unknown as FlowInput[2];
      if (focus === "intermodule") return buildFileFlow(path, fileNodes, fileEdges, { coupling: index, focus: "intermodule", callees: calleeMapFromNodes(graph.nodes as unknown as Parameters<typeof calleeMapFromNodes>[0]) });
      return buildFileFlow(path, fileNodes, fileEdges, { coupling: index });
    },
    flowSummary: async (id: string): Promise<FileFlowSummary[]> => {
      await checkProject(id);
      return (await load<{ snapshot: string | null; files: FileFlowSummary[] }>(id, "flow-summary.json")).files;
    },
    /** A scope's call flow, computed from the project's model the way the live server computes it. */
    scopeFlow: async (id: string, scope: string): Promise<ScopeFlow> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { snapshot, model } = await modelOf(id);
      return scopeFlowFor(snapshot, model, scope);
    },
    /** A scope's execution model, computed from the project's model the way the live server computes it. */
    getScopeExec: async (id: string, scope: string, execOpts: { lambdas?: boolean; focus?: FlowFocus } = {}): Promise<ExecModel> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { snapshot, model } = await modelOf(id);
      return scopeExecFor(snapshot, model, scope, execOpts);
    },
    /** The project's model, for the Symbols tab: the same model the scope payloads are computed from. */
    getSymbolModel: async (id: string): Promise<ProjectModel> => {
      await checkProject(id);
      return (await modelOf(id)).model;
    },
    /** The reverse references of a node, computed from the project's model the way the live server computes them. */
    getRefs: async (id: string, scope: string, fnId: string): Promise<ScopeRefsPayload> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { snapshot, model } = await modelOf(id);
      return refsFor(snapshot, model, scope, fnId);
    },
    /** The bounded caller chain of a node, computed from the project's model the way the live server computes it. */
    getCallerGraph: async (id: string, scope: string, fnId: string, callerOpts: CallerOptions = {}): Promise<CallerGraphPayload> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { snapshot, model } = await modelOf(id);
      return callerGraphFor(snapshot, model, scope, fnId, callerOpts);
    },
    /** The project-wide callers of each function of a scope, computed from the project's model. */
    getScopeCallers: async (id: string, scope: string): Promise<ReadonlyMap<string, readonly ExecFunctionRef[]>> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { model } = await modelOf(id);
      return scopeCallersFor(model, scope);
    },
    /** The System view of a scope, computed from the project's model. */
    getSystem: async (id: string, scope: string, tests = false): Promise<SystemModel> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { model } = await modelOf(id);
      return systemFor(model, scope, tests);
    },
    /** The Pipeline view of a scope, computed from the project's model (like getSystem). */
    getPipeline: async (id: string, scope: string, opts: { tests?: boolean } = {}): Promise<PipelineModel> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { model } = await modelOf(id);
      return pipelineFor(model, scope, opts.tests === true);
    },
    /** The stage graphs of a scope (the Stages section of the Pipeline view), computed from the project's model (like getPipeline). */
    getStages: async (id: string, scope: string, opts: { tests?: boolean; driver?: string } = {}): Promise<StagesPayload> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { model } = await modelOf(id);
      return stagesFor(model, scope, opts);
    },
    /** The Tiers view of a scope, computed from the project's model (like getSystem). */
    getTiers: async (id: string, scope: string, tests = false): Promise<TierModel> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      const { model } = await modelOf(id);
      return tiersFor(model, scope, tests);
    },
    /**
     * The architecture model as the export saved it. The model covers the whole project, so the export writes it
     * once, under the root scope, and every scope reads that file. A project with no package.json files has none.
     */
    getScopeArch: async (id: string, scope: string): Promise<ArchModel> => {
      await checkProject(id);
      const problem = scopeProblem(scope);
      if (problem) throw new ApiError(400, problem);
      return (await scopeFile<ArchModel>(id, "", "arch.json")) ?? EMPTY_ARCH;
    },
  };
}

/** The demo's source of one file, from the capture's sources.json, is the default sourceFor. */
const demo = makeStaticApi(() => DEMO_BASE);

/**
 * The demo build's api. The demo holds one project, and its id is random on every capture. Any id in the URL opens it, so a
 * link shared from an earlier deploy keeps working after the demo is captured again.
 */
export const staticApi = {
  ...demo,
  health: async () => ({ ok: true, version: "demo" }),
  projects: async () => [await demo.project("")],
  /** Facts about the captured run, shown in the demo banner. */
  meta: () => loadFrom<DemoMeta>(DEMO_BASE, "meta.json"),
};
