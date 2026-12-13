import type { IRNode, IREdge } from "@insight/ir";

/** Edge kinds that link a type to its parents. */
export const HIERARCHY_KINDS = ["structure.extends", "structure.implements"] as const;
/** Method to base method. Its targets are node ids only. */
export const OVERRIDES_KIND = "structure.overrides";

const TYPE_KIND = "structure.type";

export interface HierarchyType {
  id: string;
  name: string;
  typeKind: string;
  file?: string;
  /** 1-based, as shown to people. */
  line?: number;
  external: boolean;
}

export interface HierarchyLink {
  from: string;
  to: string;
  kind: "extends" | "implements";
}

export interface HierarchyTreeNode {
  id: string;
  children: HierarchyTreeNode[];
  repeat?: true;
}

export interface HierarchyMetrics {
  types: number;
  extends: number;
  implements: number;
  overrides: number;
  external: number;
  maxDepth: number;
}

export interface TypeHierarchy {
  types: Record<string, HierarchyType>;
  links: HierarchyLink[];
  overrides: { from: string; to: string }[];
  roots: HierarchyTreeNode[];
  metrics: HierarchyMetrics;
}

/** The id of a type that is not in the project: `ext:<scheme>:<text>`. */
export function externalId(scheme: string, text: string): string {
  return `ext:${scheme}:${text}`;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The type hierarchy of one IR snapshot. Pure, so it runs in the browser too.
 *
 * Types are `structure.type` nodes. An `extends` or `implements` edge from a type gives one link per target:
 * an id, each candidate of a candidate set, or an external type (`ext:<scheme>:<text>`, typeKind `external`)
 * for an unresolved target. `overrides` edges count only when their target is an id.
 *
 * The tree goes down from the roots: a root has incoming links and no outgoing one, and the children of a
 * type are the types that link to it, sorted by name then id. A type with several parents appears under each.
 * A type's subtree is written once, where the type first appears. A later appearance of a type that has children
 * (a shared base, or a cycle) is a leaf with `repeat: true`; a childless type is repeated without the mark.
 * Types with no links are left out.
 * `maxDepth` is the deepest tree node, in edges from its root; repeat markers count.
 */
export function buildTypeHierarchy(input: { nodes: readonly IRNode[]; edges: readonly IREdge[] }): TypeHierarchy {
  const types: Record<string, HierarchyType> = {};
  const typeIds = new Set<string>();
  for (const n of input.nodes) {
    if (n.kind !== TYPE_KIND) continue;
    typeIds.add(n.id);
    types[n.id] = {
      id: n.id,
      name: str(n.attrs.name) ?? n.id,
      typeKind: str(n.attrs.typeKind) ?? "unknown",
      external: n.attrs.external === true,
      ...(n.span ? { file: n.span.file, line: n.span.start[0] + 1 } : {}),
    };
  }

  const links: HierarchyLink[] = [];
  const overrides: { from: string; to: string }[] = [];
  const externalOf = (scheme: string, text: string): string => {
    const id = externalId(scheme, text);
    if (types[id] === undefined) types[id] = { id, name: text, typeKind: "external", external: true };
    return id;
  };

  for (const e of input.edges) {
    if (e.kind === OVERRIDES_KIND) {
      if (typeof e.to === "string") overrides.push({ from: e.from, to: e.to });
      continue;
    }
    const kind = e.kind === "structure.extends" ? "extends" : e.kind === "structure.implements" ? "implements" : undefined;
    if (kind === undefined || !typeIds.has(e.from)) continue;
    const add = (to: string) => links.push({ from: e.from, to, kind });
    const target = e.to;
    if (typeof target === "string") add(target);
    else if ("candidates" in target) for (const c of target.candidates) add(c);
    else add(externalOf(target.unresolved.scheme, target.unresolved.text));
  }

  const parentsWithChildren = new Map<string, string[]>();
  const hasOutgoing = new Set<string>();
  const hasIncoming = new Set<string>();
  for (const l of links) {
    hasOutgoing.add(l.from);
    hasIncoming.add(l.to);
    const list = parentsWithChildren.get(l.to);
    if (list) list.push(l.from);
    else parentsWithChildren.set(l.to, [l.from]);
  }

  const nameOf = (id: string): string => types[id]?.name ?? id;
  const byNameThenId = (a: string, b: string): number => compareIds(nameOf(a), nameOf(b)) || compareIds(a, b);
  const sortedUnique = (ids: string[]): string[] => [...new Set(ids)].sort(byNameThenId);

  let maxDepth = 0;
  // A type's subtree is expanded once, at its first appearance in the walk, so the tree has at most one node per link
  // (plus the roots). A later appearance of a type that has children (a shared base, or a cycle) is a repeat leaf.
  const expanded = new Set<string>();
  const expand = (id: string, depth: number): HierarchyTreeNode[] =>
    sortedUnique(parentsWithChildren.get(id) ?? []).map((child) => {
      const childDepth = depth + 1;
      if (childDepth > maxDepth) maxDepth = childDepth;
      if (expanded.has(child) && parentsWithChildren.has(child)) return { id: child, children: [], repeat: true };
      expanded.add(child);
      return { id: child, children: expand(child, childDepth) };
    });

  const roots: HierarchyTreeNode[] = sortedUnique([...hasIncoming].filter((id) => !hasOutgoing.has(id))).map((id) => {
    expanded.add(id);
    return { id, children: expand(id, 0) };
  });

  const all = Object.values(types);
  const metrics: HierarchyMetrics = {
    types: all.filter((t) => !t.external).length,
    extends: links.filter((l) => l.kind === "extends").length,
    implements: links.filter((l) => l.kind === "implements").length,
    overrides: overrides.length,
    external: all.filter((t) => t.external).length,
    maxDepth,
  };

  return { types, links, overrides, roots, metrics };
}
