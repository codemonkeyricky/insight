import { describe, expect, it } from "vitest";
import { type IREdge, type IRNode } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import { RestrictedIRView, UndeclaredFeatureError, defineLens, featureOf } from "../src/index.js";

const prov = { frontend: "fixture", confidence: "exact" as const };
const node = (id: string, facet: string, kind: string, attrs: Record<string, unknown> = {}, parent?: string): IRNode =>
  ({ id, facet, kind, attrs, provenance: prov, ...(parent ? { parent } : {}) }) as IRNode;
const edge = (from: string, to: string, facet: string, kind: string): IREdge =>
  ({ from, to, facet, kind, provenance: prov }) as IREdge;

function build(allowedKinds: string[], allowedFacets: string[]) {
  const registry = createCoreRegistry().clone();
  registry.add(
    [
      {
        kind: "x-test.rwlock-timed",
        facet: "sync",
        on: "node",
        extends: "sync.rwlock-acquire",
        attrs: { type: "object", properties: { timeoutMs: { type: "integer" } } },
      },
    ],
    "fixture-plugin",
  );
  const nodes = [
    node("a.ts", "structure", "structure.file", { path: "a.ts" }),
    node("a.ts#f", "structure", "structure.function", { name: "f" }, "a.ts"),
    node("a.ts#g", "structure", "structure.function", { name: "g" }, "a.ts"),
    node("a.ts#f/lock/1", "sync", "sync.lock-acquire", { lock: "L", mode: "exclusive" }, "a.ts#f"),
    node("a.ts#f/lock/3", "sync", "x-test.rwlock-timed", { mode: "shared", timeoutMs: 50 }, "a.ts#f"),
  ];
  const edges = [
    edge("a.ts#f", "a.ts#g", "calls", "calls.call"),
    edge("a.ts#f", "a.ts#f/lock/1", "sync", "sync.lock-acquire"),
  ];
  return new RestrictedIRView({
    nodes,
    edges,
    registry,
    allowedKinds,
    allowedFacets,
    lensId: "demo.lens",
  });
}

describe("RestrictedIRView", () => {
  const view = () => build(["structure.function", "calls.call", "sync.lock-acquire"], ["structure", "calls", "sync"]);

  it("throws UndeclaredFeatureError for an undeclared kind in nodes, edges, out, in and children", () => {
    const v = view();
    expect(() => v.nodes({ kind: "structure.file" })).toThrow(UndeclaredFeatureError);
    expect(() => v.edges({ kind: "packaging.import" })).toThrow(UndeclaredFeatureError);
    expect(() => v.out("a.ts#f", { kind: "packaging.import" })).toThrow(UndeclaredFeatureError);
    expect(() => v.in("a.ts#g", { kind: "structure.extends" })).toThrow(UndeclaredFeatureError);
    expect(() => v.children("a.ts", { kind: "structure.file" })).toThrow(UndeclaredFeatureError);
  });

  it("throws UndeclaredFeatureError for an undeclared facet in nodes, edges, out, in and children", () => {
    const v = view();
    expect(() => v.nodes({ facet: "data" })).toThrow(UndeclaredFeatureError);
    expect(() => v.edges({ facet: "flow" })).toThrow(UndeclaredFeatureError);
    expect(() => v.out("a.ts#f", { facet: "flow" })).toThrow(UndeclaredFeatureError);
    expect(() => v.in("a.ts#g", { facet: "flow" })).toThrow(UndeclaredFeatureError);
    expect(() => v.children("a.ts#f", { facet: "flow" })).toThrow(UndeclaredFeatureError);
  });

  it("works for a declared kind and facet", () => {
    const v = view();
    expect(v.nodes({ kind: "structure.function" }).map((n) => n.id)).toEqual(["a.ts#f", "a.ts#g"]);
    expect(v.nodes({ facet: "sync" }).map((n) => n.id)).toEqual(["a.ts#f/lock/1", "a.ts#f/lock/3"]);
    expect(v.edges({ kind: "calls.call" })).toHaveLength(1);
    expect(v.out("a.ts#f", { kind: "calls.call" }).map((e) => e.to)).toEqual(["a.ts#g"]);
    expect(v.in("a.ts#g", { facet: "calls" })).toHaveLength(1);
    expect(v.children("a.ts", { kind: "structure.function" }).map((n) => n.id)).toEqual(["a.ts#f", "a.ts#g"]);
  });

  it("answers a subkind of a declared root through that root", () => {
    const v = build(["sync.lock-acquire"], ["sync"]);
    expect(v.nodes({ kind: "x-test.rwlock-timed" }).map((n) => n.id)).toEqual(["a.ts#f/lock/3"]);
  });

  it("returns only declared kinds from unfiltered queries", () => {
    const v = view();
    expect(v.nodes().map((n) => n.kind).sort()).toEqual(["structure.function", "structure.function", "sync.lock-acquire", "x-test.rwlock-timed"]);
    expect(v.edges().map((e) => e.kind).sort()).toEqual(["calls.call", "sync.lock-acquire"]);
  });

  it("rows(feature) returns the declared table and throws for an undeclared one", () => {
    const v = view();
    expect(v.rows("structure.function").map((r) => r.id)).toEqual(["a.ts#f", "a.ts#g"]);
    expect(() => v.rows("structure.file")).toThrow(UndeclaredFeatureError);
  });

  it("names the feature and lens in the error message", () => {
    expect(() => view().nodes({ kind: "structure.file" })).toThrowError(
      "undeclared feature structure.file read by lens demo.lens",
    );
  });
});

describe("featureOf", () => {
  it("returns the root of a subkind and the kind itself for a root", () => {
    const registry = createCoreRegistry();
    expect(featureOf(registry, "flow.switch")).toBe("flow.branch");
    expect(featureOf(registry, "structure.function")).toBe("structure.function");
    expect(featureOf(registry, "no.such.kind")).toBe("no.such.kind");
  });
});

describe("defineLens", () => {
  it("returns the definition it is given", () => {
    const lens = defineLens({
      id: "demo",
      needs: ["structure.function"],
      run: async () => ({ findings: [], views: [], metrics: {} }),
    });
    expect(lens.id).toBe("demo");
    expect(lens.needs).toEqual(["structure.function"]);
  });
});
