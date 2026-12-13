import { describe, expect, it } from "vitest";
import type { Def, FileFacts, Ref, Span } from "@insight/query";
import { c3 } from "../src/mro.js";
import { basesOf, buildProject, moduleName, mroOf, resolveRelative } from "../src/project.js";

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

describe("moduleName", () => {
  it("strips src/, .py and a trailing __init__", () => {
    expect(moduleName("src/a/b.py")).toBe("a.b");
    expect(moduleName("a/__init__.py")).toBe("a");
    expect(moduleName("a/b.py")).toBe("a.b");
  });
});

describe("C3 MRO", () => {
  it("diamond: D(B, C), B(A), C(A) gives D, B, C, A", () => {
    const p = buildProject(
      [
        facts("m.py", [def("type", "A", "A", undefined, 0), def("type", "B", "B", undefined, 1), def("type", "C", "C", undefined, 2), def("type", "D", "D", undefined, 3)], [
          ref("ref.base", "B", "A", {}, 0, 1),
          ref("ref.base", "C", "A", {}, 0, 2),
          ref("ref.base", "D", "B", {}, 0, 3),
          ref("ref.base", "D", "C", {}, 1, 3),
        ]),
      ],
      ["m.py"],
    );
    expect(mroOf(p, "m.py#D")).toEqual(["m.py#D", "m.py#B", "m.py#C", "m.py#A"]);
  });

  it("inconsistent bases: c3 is undefined and mroOf falls back to depth-first order", () => {
    const p = buildProject(
      [
        facts(
          "m.py",
          [
            def("type", "X", "X", undefined, 0),
            def("type", "Y", "Y", undefined, 1),
            def("type", "A", "A", undefined, 2),
            def("type", "B", "B", undefined, 3),
            def("type", "Z", "Z", undefined, 4),
          ],
          [
            ref("ref.base", "A", "X", {}, 0, 2),
            ref("ref.base", "A", "Y", {}, 1, 2),
            ref("ref.base", "B", "Y", {}, 0, 3),
            ref("ref.base", "B", "X", {}, 1, 3),
            ref("ref.base", "Z", "A", {}, 0, 4),
            ref("ref.base", "Z", "B", {}, 1, 4),
          ],
        ),
      ],
      ["m.py"],
    );
    expect(c3("m.py#Z", (c) => basesOf(p, c))).toBeUndefined();
    expect(mroOf(p, "m.py#Z")).toEqual(["m.py#Z", "m.py#A", "m.py#X", "m.py#Y", "m.py#B"]);
  });
});

describe("relative imports", () => {
  it("..pkg from module a.b.c (not a package) gives a.pkg", () => {
    const p = buildProject([facts("a/b/c.py", [])], ["a/b/c.py"]);
    const m = p.byFile.get("a/b/c.py");
    expect(m).toBeDefined();
    expect(resolveRelative(m!, "..pkg")).toBe("a.pkg");
  });

  it(".x from a/__init__.py gives a.x", () => {
    const p = buildProject([facts("a/__init__.py", [])], ["a/__init__.py"]);
    const m = p.byFile.get("a/__init__.py");
    expect(m).toBeDefined();
    expect(resolveRelative(m!, ".x")).toBe("a.x");
    expect(resolveRelative(m!, "os")).toBe("os");
  });
});
