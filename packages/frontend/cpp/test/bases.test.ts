import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { IREdge, IRNode } from "@insight/ir";
import type { IRBatch, ProjectRoot } from "@insight/sdk";
import frontend from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "fixtures", "bases");
const files = ["src/bases.cc"];

const root: ProjectRoot = { path: fixtureRoot, name: "bases", allowBuildTools: false };
const readFile = async (rel: string) => readFileSync(join(fixtureRoot, rel), "utf8");

type IRRecord = IRBatch["records"][number];

async function extractAll(): Promise<IRRecord[]> {
  const batches: IRBatch[] = [];
  const ctx = { root, files, listFiles: () => [...files], readFile, log: () => undefined };
  for await (const batch of frontend.extract(ctx)) batches.push(batch);
  return batches.flatMap((b) => b.records);
}

const nodesOf = (records: IRRecord[]): IRNode[] => records.flatMap((r) => ("node" in r ? [r.node] : []));
const edgesOf = (records: IRRecord[]): IREdge[] => records.flatMap((r) => ("edge" in r ? [r.edge] : []));

describe("frontend-cpp base classes and unions", () => {
  it("emits one structure.extends edge per base, in declaration order, with visibility and virtual", async () => {
    const records = await extractAll();
    const nodes = nodesOf(records);
    const c = nodes.find((n) => n.kind === "structure.type" && n.attrs?.name === "C");
    expect(c).toBeDefined();

    const extendsEdges = edgesOf(records)
      .filter((e) => e.kind === "structure.extends" && e.from === c?.id)
      .sort((a, b) => (a.attrs?.order as number) - (b.attrs?.order as number));

    expect(extendsEdges.length).toBe(2);
    expect(extendsEdges[0].to).toEqual({ unresolved: { scheme: "cpp.type", text: "B" } });
    expect(extendsEdges[0].attrs).toEqual({ order: 0, declared: "explicit", visibility: "public", virtual: false });
    expect(extendsEdges[1].to).toEqual({ unresolved: { scheme: "cpp.type", text: "D" } });
    expect(extendsEdges[1].attrs).toEqual({ order: 1, declared: "explicit", visibility: "protected", virtual: true });
    expect(extendsEdges[0].facet).toBe("structure");
    expect(extendsEdges[0].span?.file).toBe("src/bases.cc");
  });

  it("emits a union as a structure.type with typeKind union", async () => {
    const nodes = nodesOf(await extractAll());
    const u = nodes.find((n) => n.kind === "structure.type" && n.attrs?.name === "U");
    expect(u?.attrs?.typeKind).toBe("union");
  });

  it("emits no extends edges for a struct without bases", async () => {
    const records = await extractAll();
    const nodes = nodesOf(records);
    const b = nodes.find((n) => n.kind === "structure.type" && n.attrs?.name === "B");
    expect(b?.attrs?.typeKind).toBe("struct");
    expect(edgesOf(records).filter((e) => e.kind === "structure.extends" && e.from === b?.id)).toEqual([]);
  });
});
