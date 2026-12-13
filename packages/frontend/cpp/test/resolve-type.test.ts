import { describe, expect, it } from "vitest";
import { typeResolver } from "../src/resolve-type.js";

/** A resolver context whose findNodes answers from a list of node ids (each id is `file#qualified::name`). */
function ctx(ids: string[]) {
  return {
    root: { path: "/unused", name: "t", allowBuildTools: false },
    fromFile: "x.cc",
    hasFile: () => false,
    hasNode: () => true,
    listFiles: () => [],
    findNodes: (q: { kind: string; name: string }) =>
      q.kind === "structure.type" ? ids.filter((id) => id.slice(id.lastIndexOf("#") + 1).split("::").pop() === q.name) : [],
  };
}

const resolve = (text: string, ids: string[]) => typeResolver.resolve({ scheme: "cpp.type", text }, ctx(ids));

/** n distinct types all named Base in different files. */
const many = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.h#ns${i}::Base`);

describe("cpp.type resolver: candidate counts", () => {
  it("returns null for zero candidates", async () => {
    expect(await resolve("Base", [])).toBeNull();
    expect(await resolve("Base", ["a.h#Other"])).toBeNull();
  });

  it("returns an inferred answer for exactly one candidate", async () => {
    expect(await resolve("Base", ["base.h#geo::Base"])).toEqual({
      targets: ["base.h#geo::Base"],
      confidence: "inferred",
      note: "unique type with this name",
    });
  });

  it("returns a heuristic answer for three candidates", async () => {
    const answer = await resolve("Base", many(3));
    expect(answer).toEqual({ targets: many(3), confidence: "heuristic", note: "3 types with this name" });
  });

  it("returns a heuristic answer at the upper bound of eight candidates", async () => {
    expect(await resolve("Base", many(8))).toMatchObject({ confidence: "heuristic", note: "8 types with this name" });
  });

  it("returns null for nine candidates", async () => {
    expect(await resolve("Base", many(9))).toBeNull();
  });
});

describe("cpp.type resolver: text normalisation", () => {
  it("drops a leading :: before the lookup", async () => {
    const ids = ["base.h#geo::Base"];
    expect(await resolve("::geo::Base", ids)).toEqual(await resolve("geo::Base", ids));
    expect(await resolve("::Base", ids)).toMatchObject({ targets: ids, confidence: "inferred" });
  });

  it("drops template arguments before the lookup", async () => {
    const ids = ["box.h#Box"];
    expect(await resolve("Box<int>", ids)).toMatchObject({ targets: ids, confidence: "inferred" });
    expect(await resolve("Box<std::vector<int>>", ids)).toMatchObject({ targets: ids, confidence: "inferred" });
  });

  it("looks up by the last segment of a qualified name", async () => {
    expect(await resolve("geo::Base", ["base.h#geo::Base"])).toMatchObject({ targets: ["base.h#geo::Base"] });
  });
});

describe("cpp.type resolver: qualified names", () => {
  it("keeps only candidates whose qualified name matches the text", async () => {
    const ids = ["base.h#geo::Base", "other.h#util::Base", "shapes.ts#Base"];
    expect(await resolve("geo::Base", ids)).toEqual({
      targets: ["base.h#geo::Base"],
      confidence: "inferred",
      note: "unique type with this name",
    });
  });

  it("accepts a candidate whose qualified name ends with the text", async () => {
    const ids = ["base.h#app::geo::Base"];
    expect(await resolve("geo::Base", ids)).toMatchObject({ targets: ids, confidence: "inferred" });
  });

  it("returns null when the qualifier matches no candidate", async () => {
    expect(await resolve("other::Base", ["base.h#geo::Base"])).toBeNull();
  });

  it("applies the qualifier filter before counting candidates", async () => {
    const ids = [...many(9), "geo.h#geo::Base"];
    expect(await resolve("geo::Base", ids)).toEqual({
      targets: ["geo.h#geo::Base"],
      confidence: "inferred",
      note: "unique type with this name",
    });
  });
});

describe("cpp.type resolver: no lookup", () => {
  it("returns null when the context has no findNodes", async () => {
    const bare = { root: { path: "/unused", name: "t", allowBuildTools: false }, fromFile: "x.cc", hasFile: () => false, hasNode: () => true, listFiles: () => [] };
    expect(await typeResolver.resolve({ scheme: "cpp.type", text: "Base" }, bare)).toBeNull();
  });
});
