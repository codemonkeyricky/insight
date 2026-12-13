import { describe, expect, it } from "vitest";
import type { IRRecord, IRNode, UnresolvedRef } from "@insight/ir";
import type { ResolveContext, ResolveAnswer, Resolver } from "@insight/sdk";
import { link, type LinkResolver, type LinkShard } from "../src/linker.js";

const root = { path: "/tmp-not-used", name: "fixture", allowBuildTools: false };
const PROV = { frontend: "fixture", confidence: "exact" as const };

function node(id: string, kind: string, name?: string): IRRecord {
  const n: IRNode = {
    id,
    facet: "structure",
    kind,
    attrs: name === undefined ? {} : { name },
    provenance: PROV,
  };
  return { node: n };
}

/** Runs one link over the given nodes, with a probe resolver that stores what findNodes returned for each query. */
async function probe(
  records: IRRecord[],
  queries: { kind: string; name: string }[],
  registry?: { subkinds(kind: string): string[] },
) {
  const seen: string[][] = [];
  const resolver: Resolver = {
    scheme: "test.find",
    priority: 10,
    async resolve(_ref: UnresolvedRef["unresolved"], ctx: ResolveContext): Promise<ResolveAnswer | null> {
      for (const q of queries) seen.push([...(ctx.findNodes?.(q) ?? ["<absent>"])]);
      return null;
    },
  };
  const probeResolver: LinkResolver = { id: "probe", resolver };
  const shard: LinkShard = {
    frontend: "fixture",
    file: "a.cc",
    records: [
      ...records,
      { edge: { from: "a.cc", to: { unresolved: { scheme: "test.find", text: "x" } }, facet: "structure", kind: "structure.extends", provenance: PROV } },
    ],
  };
  await link({ root, files: ["a.cc", "base.h"], shards: [shard], resolvers: [probeResolver], registry });
  return seen;
}

describe("findNodes", () => {
  it("returns the nodes of the queried kind whose attrs.name matches", async () => {
    const seen = await probe(
      [node("base.h#geo::Base", "structure.type", "Base"), node("shapes.ts#Base", "structure.type", "Base"), node("base.h#geo", "structure.namespace", "Base")],
      [{ kind: "structure.type", name: "Base" }],
    );
    expect(seen[0]?.sort()).toEqual(["base.h#geo::Base", "shapes.ts#Base"]);
  });

  it("returns nothing for a name no node carries", async () => {
    const seen = await probe([node("base.h#geo::Base", "structure.type", "Base")], [{ kind: "structure.type", name: "Circle" }]);
    expect(seen[0]).toEqual([]);
  });

  it("matches the exact kind only when no registry is given", async () => {
    const records = [node("a.h#Child", "structure.class", "Child"), node("b.h#Child", "structure.type", "Child")];
    const seen = await probe(records, [{ kind: "structure.type", name: "Child" }]);
    expect(seen[0]).toEqual(["b.h#Child"]);
  });

  it("includes subkinds reported by the registry", async () => {
    const registry = { subkinds: (k: string) => (k === "structure.type" ? ["structure.type", "structure.class"] : [k]) };
    const records = [node("a.h#Child", "structure.class", "Child"), node("b.h#Child", "structure.type", "Child"), node("c.h#Child", "structure.function", "Child")];
    const seen = await probe(records, [{ kind: "structure.type", name: "Child" }], registry);
    expect(seen[0]?.sort()).toEqual(["a.h#Child", "b.h#Child"]);
  });

  it("answers several queries in one run from the same index", async () => {
    const seen = await probe(
      [node("a.h#A", "structure.type", "A"), node("b.h#B", "structure.type", "B")],
      [{ kind: "structure.type", name: "A" }, { kind: "structure.type", name: "B" }],
    );
    expect(seen).toEqual([["a.h#A"], ["b.h#B"]]);
  });
});
