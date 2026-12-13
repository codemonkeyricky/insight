import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type IRDocument } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import * as fx from "@insight/sdk/testing";
import { type Lens, type ProjectRoot } from "@insight/sdk";
import { runLensOnScope, type LoadedLens } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const SCRATCH = join(here, "..", ".insight-test", `scoped-parity-${process.pid}`);
const root: ProjectRoot = { path: join(SCRATCH, "project"), name: "project", allowBuildTools: false };
const registry = createCoreRegistry();

function loaded(lens: Lens): LoadedLens {
  return { manifest: { id: lens.id, version: "1.0.0", irVersion: "1", roles: {} }, dir: SCRATCH, lens };
}

/** Two files, one call across them. */
const doc: IRDocument = {
  nodes: [
    fx.node("src/a.ts", "structure", "structure.file", { attrs: { path: "src/a.ts" }, span: fx.span("src/a.ts", 0, 0, 0, 0) }),
    fx.node("src/a.ts#a", "structure", "structure.function", { attrs: { name: "a" }, parent: "src/a.ts", span: fx.span("src/a.ts", 1, 0, 2, 1) }),
    fx.node("src/b.ts", "structure", "structure.file", { attrs: { path: "src/b.ts" }, span: fx.span("src/b.ts", 0, 0, 0, 0) }),
    fx.node("src/b.ts#b", "structure", "structure.function", { attrs: { name: "b" }, parent: "src/b.ts", span: fx.span("src/b.ts", 1, 0, 2, 1) }),
  ],
  edges: [fx.edge("src/a.ts#a", "src/b.ts#b", "calls", "calls.call")],
  findings: [],
};

const count: LoadedLens = loaded({
  id: "count",
  title: "Count",
  requires: ["structure"],
  run: async (view) => ({ findings: [], views: [], metrics: { nodes: view.nodes().length } }),
});

/** The non-root scopes the scoped-analysis tests use. */
const scopes = ["src/a.ts", "src", "src/b.ts"];

describe("scoped runs: legacy view and tables view agree", () => {
  beforeAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
    mkdirSync(SCRATCH, { recursive: true });
  });
  afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

  for (const scope of scopes) {
    it(`gives the same status and result on scope "${scope}"`, async () => {
      // Each call gets its own state folder, so neither run reads the other's stored result.
      const legacy = await runLensOnScope({
        doc,
        registry,
        root,
        snapshot: "snap-parity",
        scope,
        lens: count,
        configs: {},
        view: "legacy",
        stateDir: mkdtempSync(join(SCRATCH, "legacy-")),
      });
      const tables = await runLensOnScope({
        doc,
        registry,
        root,
        snapshot: "snap-parity",
        scope,
        lens: count,
        configs: {},
        stateDir: mkdtempSync(join(SCRATCH, "tables-")),
      });
      expect(tables.status).toBe(legacy.status);
      expect(tables.result).toEqual(legacy.result);
    });
  }
});
