import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { IRBatch } from "@insight/sdk";
import type { IRRecord, IREdge } from "@insight/ir";
import frontend from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "fixtures", "extends");
const files = ["base_c.sv", "child_c.sv"];

async function extract(): Promise<IRRecord[]> {
  const batches: IRBatch[] = [];
  const ctx = {
    root: { path: dir, name: "extends", allowBuildTools: false },
    files,
    listFiles: () => [...files],
    readFile: async (rel: string) => readFileSync(join(dir, rel), "utf8"),
    log: () => undefined,
  };
  for await (const batch of frontend.extract(ctx)) batches.push(batch);
  return batches.flatMap((b) => b.records);
}

describe("class extends", () => {
  it("emits one structure.extends edge from the child class to the base class in another file", async () => {
    const records = await extract();
    const edges = records.flatMap((r) => ("edge" in r ? [r.edge as IREdge] : []));
    const ext = edges.filter((e) => e.kind === "structure.extends");
    expect(ext).toHaveLength(1);
    const [edge] = ext;
    expect(edge.from).toBe("child_c.sv#child_c");
    expect(edge.to).toBe("base_c.sv#base_c");
    expect(edge.attrs).toEqual({ order: 0, declared: "explicit" });
    expect(edge.facet).toBe("structure");
  });
});
