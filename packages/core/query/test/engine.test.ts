import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { extractFacts, loadPack } from "../src/index.js";
import type { FileFacts, LoadedPack } from "../src/index.js";

const require = createRequire(import.meta.url);
const WASM = require.resolve("tree-sitter-python/tree-sitter-python.wasm");

// Lines 1-5 of the Python structure query, plus the call query.
const QUERY = [
  "(class_definition name: (identifier) @def.type.name) @def.type",
  "(function_definition name: (identifier) @def.function.name) @def.function",
  "(class_definition superclasses: (argument_list (identifier) @ref.base))",
  "(class_definition superclasses: (argument_list (attribute) @ref.base))",
  "(class_definition superclasses: (argument_list (subscript) @ref.base))",
  "(call function: (_) @ref.call.callee) @ref.call",
].join("\n");

const SRC = [
  "class Outer:",
  "    class Inner:",
  "        def m(self): pass",
  "    def m(self): pass",
  "def f(): pass",
  "def f(): pass",
  "class C(A, B): pass",
  "f()",
].join("\n") + "\n";

describe("extractFacts on Python", () => {
  let pack: LoadedPack;
  let facts: FileFacts;

  beforeAll(async () => {
    pack = await loadPack({ id: "frontend-python", wasmPath: WASM, queries: [QUERY] });
    facts = extractFacts(pack, "m.py", SRC);
  });

  it("(a) def qnames come in source order, with a suffix on the repeated qname", () => {
    expect(facts.defs.map((d) => d.qname)).toEqual(["Outer", "Outer.Inner", "Outer.Inner.m", "Outer.m", "f", "f@6", "C"]);
  });

  it("(b) parents follow nesting: Outer.Inner.m is inside Outer.Inner, Outer has none", () => {
    const m = facts.defs.find((d) => d.qname === "Outer.Inner.m");
    const outer = facts.defs.find((d) => d.qname === "Outer");
    expect(m?.parent).toBe("Outer.Inner");
    expect(outer?.parent).toBeUndefined();
  });

  it("(c) base refs of C are A (order 0) and B (order 1), owned by C", () => {
    const bases = facts.refs.filter((r) => r.name === "ref.base");
    expect(bases.map((r) => ({ text: r.text, order: r.order, owner: r.owner }))).toEqual([
      { text: "A", order: 0, owner: "C" },
      { text: "B", order: 1, owner: "C" },
    ]);
  });

  it("(d) the call on line 8 is module level and records its callee", () => {
    const call = facts.refs.find((r) => r.name === "ref.call" && r.span.start[0] === 7);
    expect(call).toBeDefined();
    expect(call?.owner).toBeUndefined();
    expect(call?.parts.callee).toBe("f");
  });

  it("(e) spans are 0-based [row,col]", () => {
    const outer = facts.defs.find((d) => d.qname === "Outer");
    const inner = facts.defs.find((d) => d.qname === "Outer.Inner");
    expect(outer?.span.start).toEqual([0, 0]);
    expect(inner?.nameSpan.start).toEqual([1, 10]);
  });
});
