import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type IREdge, type IRRecord, validateIR } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import { runFrontendConformance, type ExtractContext, type IRBatch, type ProjectRoot } from "@insight/sdk";
import frontend from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "fixtures", "basic");
const files = ["pkg/__init__.py", "pkg/base.py", "pkg/use.py"];
const root: ProjectRoot = { path: fixtureRoot, name: "basic", allowBuildTools: false };
const readFile = async (rel: string) => readFileSync(join(fixtureRoot, rel), "utf8");

async function extractAll(): Promise<IRBatch[]> {
  const ctx: ExtractContext = { root, files, listFiles: () => files, readFile, log: () => {} };
  const batches: IRBatch[] = [];
  for await (const b of frontend.extract(ctx)) batches.push(b);
  return batches;
}

function edgesOf(records: IRRecord[], kind: string): IREdge[] {
  return records.flatMap((r) => ("edge" in r && r.edge.kind === kind ? [r.edge] : []));
}

describe("frontend-python", () => {
  it("passes every conformance-kit check on the fixture", async () => {
    const report = await runFrontendConformance({ frontend, root, files, readFile, registry: createCoreRegistry() });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("emits the diamond overrides edge and validates every batch", async () => {
    const batches = await extractAll();
    const records = batches.flatMap((b) => b.records);
    const overrides = edgesOf(records, "structure.overrides");
    expect(overrides).toEqual(
      expect.arrayContaining([expect.objectContaining({ from: "pkg/base.py#D.run", to: "pkg/base.py#B.run" })]),
    );
    for (const batch of batches) {
      const text = batch.records.map((r) => JSON.stringify(r)).join("\n");
      const report = validateIR(text, createCoreRegistry(), { closed: false });
      expect(report.errors, batch.file).toEqual([]);
    }
  });
});
