import { describe, expect, it } from "vitest";
import type { IREdge, IRNode } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import { IRView } from "@insight/sdk";
import { buildTypeHierarchy, externalId, type HierarchyTreeNode } from "../src/hierarchy.js";
import { lensTypeHierarchy } from "../src/index.js";

const PROV: IRNode["provenance"] = { frontend: "fixture", confidence: "exact" };
const FILE = "src/types.ts";

/** A structure.type node. `line` gives it a span on FILE. */
const type = (id: string, name: string, opts: { typeKind?: string; line?: number } = {}): IRNode => ({
  id,
  facet: "structure",
  kind: "structure.type",
  attrs: { name, typeKind: opts.typeKind ?? "class" },
  ...(opts.line !== undefined ? { span: { file: FILE, start: [opts.line, 0], end: [opts.line, 20] } } : {}),
  provenance: PROV,
});

const fn = (id: string): IRNode => ({ id, facet: "structure", kind: "structure.function", attrs: { name: id }, provenance: PROV });

const link = (from: string, to: string | IREdge["to"], kind: "structure.extends" | "structure.implements" = "structure.extends"): IREdge => ({
  from,
  to: to as IREdge["to"],
  facet: "structure",
  kind,
  attrs: { order: 0, declared: "explicit" },
  provenance: PROV,
});

const unresolved = (scheme: string, text: string): IREdge["to"] => ({ unresolved: { scheme, text } });

describe("buildTypeHierarchy", () => {
  it("links a type to its base by id, with the tree and the type record", () => {
    const h = buildTypeHierarchy({
      nodes: [type("Base", "Base", { line: 1 }), type("A", "A", { line: 4 })],
      edges: [link("A", "Base")],
    });
    expect(h.links).toEqual([{ from: "A", to: "Base", kind: "extends" }]);
    expect(h.types.A).toEqual({ id: "A", name: "A", typeKind: "class", external: false, file: FILE, line: 5 });
    expect(h.roots).toEqual([{ id: "Base", children: [{ id: "A", children: [] }] }]);
  });

  it("ignores extends edges from things that are not types, and overrides with unresolved targets", () => {
    const h = buildTypeHierarchy({
      nodes: [type("Base", "Base"), type("A", "A"), fn("A.run")],
      edges: [
        link("A.run", "Base"),
        { from: "A.run", to: "Base.run", facet: "structure", kind: "structure.overrides", provenance: PROV },
        { from: "A.run", to: unresolved("ts.type", "X"), facet: "structure", kind: "structure.overrides", provenance: PROV },
        { from: "A", to: "Base.run", facet: "structure", kind: "structure.overrides", provenance: PROV },
      ],
    });
    expect(h.links).toEqual([]);
    expect(h.overrides).toEqual([
      { from: "A.run", to: "Base.run" },
      { from: "A", to: "Base.run" },
    ]);
    expect(h.roots).toEqual([]);
  });

  it("links an unresolved target to ext:<scheme>:<text>, typed as external", () => {
    const h = buildTypeHierarchy({
      nodes: [type("E", "E")],
      edges: [link("E", unresolved("ts.type", "Error"))],
    });
    const id = externalId("ts.type", "Error");
    expect(id).toBe("ext:ts.type:Error");
    expect(h.links).toEqual([{ from: "E", to: "ext:ts.type:Error", kind: "extends" }]);
    expect(h.types[id]).toEqual({ id: "ext:ts.type:Error", name: "Error", typeKind: "external", external: true });
    expect(h.roots).toEqual([{ id: "ext:ts.type:Error", children: [{ id: "E", children: [] }] }]);
  });

  it("gives one link per candidate of a candidate set", () => {
    const h = buildTypeHierarchy({
      nodes: [type("P1", "P1"), type("P2", "P2"), type("M", "M")],
      edges: [link("M", { candidates: ["P1", "P2"] }, "structure.implements")],
    });
    expect(h.links).toEqual([
      { from: "M", to: "P1", kind: "implements" },
      { from: "M", to: "P2", kind: "implements" },
    ]);
  });

  it("shows a type with several parents under each of them", () => {
    const h = buildTypeHierarchy({
      nodes: [type("P1", "Parent one"), type("P2", "Parent two"), type("M", "M")],
      edges: [link("M", "P1", "structure.extends"), link("M", "P2", "structure.implements")],
    });
    expect(h.roots).toEqual([
      { id: "P1", children: [{ id: "M", children: [] }] },
      { id: "P2", children: [{ id: "M", children: [] }] },
    ]);
    expect(h.metrics.extends).toBe(1);
    expect(h.metrics.implements).toBe(1);
  });

  it("marks a node already on its path as repeat when two types extend each other", () => {
    // A extends R and B; B extends A. R is the only root.
    const h = buildTypeHierarchy({
      nodes: [type("R", "R"), type("A", "A"), type("B", "B")],
      edges: [link("A", "R"), link("A", "B"), link("B", "A")],
    });
    expect(h.roots).toEqual([
      {
        id: "R",
        children: [{ id: "A", children: [{ id: "B", children: [{ id: "A", children: [], repeat: true }] }] }],
      },
    ]);
    expect(h.metrics.maxDepth).toBe(3);
  });

  it("expands a layered diamond once, so the tree has at most one node per link plus the roots", () => {
    // 20 levels of two types; each type extends both types of the level above. Expanding every path would double at each level.
    const LEVELS = 20;
    const id = (level: number, side: "a" | "b") => `L${level}${side}`;
    const nodes: IRNode[] = [];
    const edges: IREdge[] = [];
    for (let level = 0; level < LEVELS; level++) {
      for (const side of ["a", "b"] as const) {
        nodes.push(type(id(level, side), id(level, side)));
        if (level === 0) continue;
        for (const below of ["a", "b"] as const) edges.push(link(id(level, side), id(level - 1, below)));
      }
    }
    const h = buildTypeHierarchy({ nodes, edges });
    const countNodes = (list: HierarchyTreeNode[]): number => list.reduce((n, c) => n + 1 + countNodes(c.children), 0);
    expect(h.links).toHaveLength(2 * 2 * (LEVELS - 1));
    expect(h.roots.map((r) => r.id)).toEqual([id(0, "a"), id(0, "b")]);
    expect(countNodes(h.roots)).toBeLessThanOrEqual(h.links.length + h.roots.length);
    expect(h.metrics.maxDepth).toBe(LEVELS - 1);
  });

  it("counts the metrics for the self-index style fixture", () => {
    // class Base { run() {} } interface I {} interface J extends I {} class A extends Base implements J { run() {} } class E extends Error {}
    const h = buildTypeHierarchy({
      nodes: [
        type("Base", "Base", { line: 1 }),
        type("I", "I", { typeKind: "interface", line: 2 }),
        type("J", "J", { typeKind: "interface", line: 3 }),
        type("A", "A", { line: 4 }),
        type("E", "E", { line: 5 }),
        fn("Base.run"),
        fn("A.run"),
      ],
      edges: [
        link("A", "Base"),
        link("A", "J", "structure.implements"),
        link("J", "I"),
        link("E", unresolved("ts.type", "Error")),
        { from: "A.run", to: "Base.run", facet: "structure", kind: "structure.overrides", provenance: PROV },
      ],
    });
    expect(h.metrics).toEqual({ types: 5, extends: 3, implements: 1, overrides: 1, external: 1, maxDepth: 2 });
    expect(h.overrides).toEqual([{ from: "A.run", to: "Base.run" }]);
    expect(h.roots).toEqual([
      { id: "Base", children: [{ id: "A", children: [] }] },
      { id: "ext:ts.type:Error", children: [{ id: "E", children: [] }] },
      { id: "I", children: [{ id: "J", children: [{ id: "A", children: [] }] }] },
    ]);
  });

  it("omits types with no links and returns zero metrics for an empty graph", () => {
    const h = buildTypeHierarchy({ nodes: [type("Lonely", "Lonely")], edges: [] });
    expect(h.roots).toEqual([]);
    expect(h.metrics).toEqual({ types: 1, extends: 0, implements: 0, overrides: 0, external: 0, maxDepth: 0 });
  });
});

describe("lensTypeHierarchy", () => {
  it("builds the tree and table views and the metrics from an IR view", async () => {
    const nodes = [type("Base", "Base", { line: 1 }), type("A", "A", { line: 4 })];
    const edges = [link("A", "Base"), link("A", unresolved("ts.type", "Error"), "structure.implements")];
    const view = new IRView({ nodes, edges, registry: createCoreRegistry() });
    const result = await lensTypeHierarchy.run(view, { root: { path: "/unused", name: "fixture", allowBuildTools: false }, resultOf: () => undefined });

    expect(lensTypeHierarchy.id).toBe("lens-type-hierarchy");
    expect(lensTypeHierarchy.requires).toEqual(["structure"]);
    expect(result.findings).toEqual([]);
    expect(result.metrics).toEqual({ types: 2, extends: 1, implements: 1, overrides: 0, external: 1, maxDepth: 1 });

    const tree = result.views[0];
    expect(tree).toMatchObject({ type: "tree", id: "hierarchy", root: { label: "Types" } });
    if (tree?.type !== "tree") throw new Error("expected a tree view");
    expect(tree.root.children?.map((c) => c.label)).toEqual(["Base (class)", "Error (external)"]);
    expect(tree.root.children?.[0]?.children?.[0]).toMatchObject({ label: "A (class)", span: { file: FILE, start: [4, 0], end: [4, 20] } });

    const table = result.views[1];
    expect(table).toMatchObject({
      type: "table",
      id: "types",
      columns: ["Type", "Kind", "Extends", "Implements", "File"],
      rows: [
        ["A", "class", "Base", "Error", `${FILE}:5`],
        ["Base", "class", "", "", `${FILE}:2`],
      ],
    });
  });
});
