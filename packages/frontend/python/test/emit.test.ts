import { describe, expect, it } from "vitest";
import { type IREdge, type IRNode, type IRRecord, validateIR } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import type { Def, FileFacts, Ref, Span } from "@insight/query";
import { emitFile } from "../src/emit.js";
import { buildProject, type PyProject } from "../src/project.js";

const at = (row: number): Span => ({ file: "", start: [row, 0], end: [row, 1] });
const def = (kind: "type" | "function", name: string, qname: string, parent: string | undefined, row: number): Def => ({
  kind,
  name,
  qname,
  parent,
  span: at(row),
  nameSpan: at(row),
});
const ref = (name: string, owner: string | undefined, text: string, parts: Record<string, string>, order: number, row: number): Ref => ({
  name,
  owner,
  text,
  span: at(row),
  parts,
  order,
});
/** Hand-built facts for one file. Spans take the file name. */
const facts = (file: string, defs: Def[], refs: Ref[] = []): FileFacts => ({
  file,
  defs: defs.map((d) => ({ ...d, span: { ...d.span, file }, nameSpan: { ...d.nameSpan, file } })),
  refs: refs.map((r) => ({ ...r, span: { ...r.span, file } })),
});

const registry = () => createCoreRegistry();

function recordsOf(p: PyProject, file: string): IRRecord[] {
  return emitFile(p, file).records;
}
function edgesOf(records: IRRecord[], kind: string): IREdge[] {
  return records.flatMap((r) => ("edge" in r && r.edge.kind === kind ? [r.edge] : []));
}
function nodesOf(records: IRRecord[]): IRNode[] {
  return records.flatMap((r) => ("node" in r ? [r.node] : []));
}
/** Every batch of the project, joined as NDJSON, must validate with no errors. */
function expectValid(p: PyProject, files: string[]): void {
  for (const file of files) {
    const text = recordsOf(p, file).map((r) => JSON.stringify(r)).join("\n");
    const report = validateIR(text, registry(), { closed: false });
    expect(report.errors, file).toEqual([]);
  }
}

describe("emitFile", () => {
  it("cross-file extends: b.py Admin(User) from a.py gives an inferred extends edge", () => {
    const a = facts("a.py", [def("type", "User", "User", undefined, 0)]);
    const b = facts(
      "b.py",
      [def("type", "Admin", "Admin", undefined, 0)],
      [ref("ref.from", undefined, "User", { module: "a", name: "User" }, 0, 0), ref("ref.base", "Admin", "User", {}, 0, 0)],
    );
    const p = buildProject([a, b], ["a.py", "b.py"]);
    const edges = edgesOf(recordsOf(p, "b.py"), "structure.extends");
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      from: "b.py#Admin",
      to: "a.py#User",
      facet: "structure",
      attrs: { order: 0, declared: "explicit" },
      provenance: { frontend: "frontend-python", confidence: "inferred" },
    });
    expectValid(p, ["a.py", "b.py"]);
  });

  it("protocol: Sq(Shape) with Shape(Protocol) gives one implements edge, and no edge for Protocol", () => {
    const m = facts(
      "m.py",
      [def("type", "Shape", "Shape", undefined, 1), def("type", "Sq", "Sq", undefined, 2)],
      [
        ref("ref.from", undefined, "Protocol", { module: "typing", name: "Protocol" }, 0, 0),
        ref("ref.base", "Shape", "Protocol", {}, 0, 1),
        ref("ref.base", "Sq", "Shape", {}, 0, 2),
      ],
    );
    const p = buildProject([m], ["m.py"]);
    const records = recordsOf(p, "m.py");
    const implementsEdges = edgesOf(records, "structure.implements");
    expect(implementsEdges).toHaveLength(1);
    expect(implementsEdges[0]).toMatchObject({ from: "m.py#Sq", to: "m.py#Shape", attrs: { order: 0, declared: "explicit" } });
    expect(edgesOf(records, "structure.extends")).toHaveLength(0);
    const shape = nodesOf(records).find((n) => n.id === "m.py#Shape");
    expect(shape?.attrs).toMatchObject({ typeKind: "protocol" });
    expectValid(p, ["m.py"]);
  });

  it("unresolved base: class E(Exception) targets py.type Exception", () => {
    const m = facts("m.py", [def("type", "E", "E", undefined, 0)], [ref("ref.base", "E", "Exception", {}, 0, 0)]);
    const p = buildProject([m], ["m.py"]);
    const edges = edgesOf(recordsOf(p, "m.py"), "structure.extends");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.to).toEqual({ unresolved: { scheme: "py.type", text: "Exception" } });
    expectValid(p, ["m.py"]);
  });

  it("overrides: Admin.save points to User.save with empty attrs", () => {
    const m = facts(
      "m.py",
      [
        def("type", "User", "User", undefined, 0),
        def("function", "save", "User.save", "User", 1),
        def("type", "Admin", "Admin", undefined, 2),
        def("function", "save", "Admin.save", "Admin", 3),
      ],
      [ref("ref.base", "Admin", "User", {}, 0, 2)],
    );
    const p = buildProject([m], ["m.py"]);
    const edges = edgesOf(recordsOf(p, "m.py"), "structure.overrides");
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({ from: "m.py#Admin.save", to: "m.py#User.save", attrs: {} });
    expectValid(p, ["m.py"]);
  });

  it("call forms: self, super(), module attribute, and an unresolved os.getcwd", () => {
    const mod = facts("mod.py", [def("function", "g", "g", undefined, 0)]);
    const m = facts(
      "m.py",
      [
        def("type", "Base", "Base", undefined, 0),
        def("function", "save", "Base.save", "Base", 1),
        def("type", "Child", "Child", undefined, 2),
        def("function", "save", "Child.save", "Child", 3),
        def("function", "go", "Child.go", "Child", 4),
      ],
      [
        ref("ref.import", undefined, "mod", { module: "mod" }, 0, 0),
        ref("ref.base", "Child", "Base", {}, 0, 2),
        ref("ref.call", "Child.go", "self.save()", { callee: "self.save" }, 0, 5),
        ref("ref.call", "Child.go", "super().save()", { callee: "super().save" }, 1, 6),
        ref("ref.call", "Child.go", "mod.g()", { callee: "mod.g" }, 2, 7),
        ref("ref.call", "Child.go", "os.getcwd()", { callee: "os.getcwd" }, 3, 8),
      ],
    );
    const p = buildProject([m, mod], ["m.py", "mod.py"]);
    const records = recordsOf(p, "m.py");
    const calls = edgesOf(records, "calls.call");
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({ from: "m.py#Child.go", to: "m.py#Child.save", attrs: { callee: "self.save" } });
    expect(calls[1]).toMatchObject({ from: "m.py#Child.go", to: "m.py#Base.save", attrs: { callee: "super().save" } });
    expect(calls[2]).toMatchObject({ from: "m.py#Child.go", to: "mod.py#g", attrs: { callee: "mod.g" } });
    expect(calls[3]).toMatchObject({ from: "m.py#Child.go", to: { unresolved: { scheme: "py.call", text: "os.getcwd" } } });
    const imports = edgesOf(records, "packaging.import");
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({ from: "m.py", to: "mod.py", attrs: { specifier: "mod" } });
    expectValid(p, ["m.py", "mod.py"]);
  });

  it("empty batch for a vendored path", () => {
    const m = facts(".venv/lib/x.py", [def("type", "X", "X", undefined, 0)]);
    const p = buildProject([m], [".venv/lib/x.py"]);
    expect(emitFile(p, ".venv/lib/x.py")).toEqual({ file: ".venv/lib/x.py", records: [] });
  });
});
