import type { IRView, Lens, LensResult, TableView, TreeNode, TreeView, ViewSpan } from "@insight/sdk";
import { buildTypeHierarchy, type HierarchyTreeNode, type TypeHierarchy } from "./hierarchy.js";

export {
  buildTypeHierarchy,
  externalId,
  HIERARCHY_KINDS,
  OVERRIDES_KIND,
  type HierarchyLink,
  type HierarchyMetrics,
  type HierarchyTreeNode,
  type HierarchyType,
  type TypeHierarchy,
} from "./hierarchy.js";

const rowFile = (file: string | undefined, line: number | undefined): string => (file === undefined ? "" : line === undefined ? file : `${file}:${line}`);

export const lensTypeHierarchy: Lens = {
  id: "lens-type-hierarchy",
  title: "Type hierarchy",
  requires: ["structure"],
  needs: ["structure.type", "structure.extends", "structure.implements"],
  uses: ["structure.overrides"],

  async run(view: IRView): Promise<LensResult> {
    const nodes = view.nodes({ facet: "structure" });
    const edges = view.edges({ facet: "structure" });
    const h: TypeHierarchy = buildTypeHierarchy({ nodes, edges });

    const spanOf = new Map<string, ViewSpan>();
    for (const n of nodes) if (n.kind === "structure.type" && n.span) spanOf.set(n.id, n.span);

    const labelOf = (id: string): string => {
      const t = h.types[id];
      return t ? `${t.name} (${t.typeKind})` : id;
    };
    const toTreeNode = (n: HierarchyTreeNode): TreeNode => {
      const span = spanOf.get(n.id);
      return {
        label: labelOf(n.id),
        kind: h.types[n.id]?.external ? "external" : "type",
        ...(n.repeat ? { detail: "repeat" } : {}),
        ...(span ? { span } : {}),
        children: n.children.map(toTreeNode),
      };
    };
    const tree: TreeView = {
      type: "tree",
      id: "hierarchy",
      title: "Type hierarchy",
      root: { label: "Types", children: h.roots.map(toTreeNode) },
    };

    const linked = new Set<string>();
    for (const l of h.links) {
      linked.add(l.from);
      linked.add(l.to);
    }
    // Base names by source type, in link order, so each lookup is O(1) instead of a scan of all links.
    const basesOf = new Map<string, { extends: string[]; implements: string[] }>();
    for (const l of h.links) {
      const bases = basesOf.get(l.from) ?? { extends: [], implements: [] };
      bases[l.kind].push(h.types[l.to]?.name ?? l.to);
      basesOf.set(l.from, bases);
    }
    const namesOf = (from: string, kind: "extends" | "implements"): string => (basesOf.get(from)?.[kind] ?? []).join(", ");
    const linkedTypes = Object.values(h.types)
      .filter((t) => !t.external && linked.has(t.id))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const table: TableView = {
      type: "table",
      id: "types",
      title: "Types",
      columns: ["Type", "Kind", "Extends", "Implements", "File"],
      rows: linkedTypes.map((t) => [t.name, t.typeKind, namesOf(t.id, "extends"), namesOf(t.id, "implements"), rowFile(t.file, t.line)]),
      spans: linkedTypes.map((t) => spanOf.get(t.id) ?? null),
    };

    const m = h.metrics;
    return {
      findings: [],
      views: [tree, table],
      metrics: {
        types: m.types,
        extends: m.extends,
        implements: m.implements,
        overrides: m.overrides,
        external: m.external,
        maxDepth: m.maxDepth,
      },
    };
  },
};

export default lensTypeHierarchy;
