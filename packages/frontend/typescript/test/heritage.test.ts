import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { EdgeTarget, IREdge } from "@insight/ir";
import frontend from "../src/index.js";

// Heritage edges: extends and implements between a class or interface and the types it names, and the methods a class
// overrides from its base classes. Names the project does not declare stay unresolved, under their own scheme.
const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "fixtures", "heritage");
const files = ["src/shapes.ts"];
const root = { path: fixtureRoot, name: "heritage", allowBuildTools: false };
const readFile = async (rel: string) => readFileSync(join(fixtureRoot, rel), "utf8");

async function edges(): Promise<IREdge[]> {
  const ctx = { root, files, listFiles: () => [...files], readFile, log: () => undefined };
  const out: IREdge[] = [];
  for await (const batch of frontend.extract(ctx)) {
    for (const record of batch.records) if ("edge" in record) out.push(record.edge);
  }
  return out;
}

const targetText = (to: EdgeTarget): string =>
  typeof to === "string" ? to : "unresolved" in to ? `unresolved ${to.unresolved.scheme} ${to.unresolved.text}` : `candidates ${JSON.stringify(to)}`;

const pairs = (all: IREdge[], kind: string) =>
  all
    .filter((e) => e.kind === kind)
    .map((e) => `${e.from} -> ${targetText(e.to)}`)
    .sort();

describe("heritage edges", () => {
  it("emits extends for classes and interfaces, resolved or unresolved", async () => {
    expect(pairs(await edges(), "structure.extends")).toEqual([
      "src/shapes.ts#A -> src/shapes.ts#Base",
      "src/shapes.ts#E -> unresolved ts.type Error",
      "src/shapes.ts#J -> src/shapes.ts#I",
    ]);
  });

  it("emits implements for a class's implemented interfaces", async () => {
    expect(pairs(await edges(), "structure.implements")).toEqual(["src/shapes.ts#A -> src/shapes.ts#J"]);
  });

  it("emits one override from the subclass method to the base method", async () => {
    expect(pairs(await edges(), "structure.overrides")).toEqual(["src/shapes.ts#A.run -> src/shapes.ts#Base.run"]);
  });
});
