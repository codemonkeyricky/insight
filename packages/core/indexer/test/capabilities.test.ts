import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IRDocument } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import type { Lens, ProjectRoot } from "@insight/sdk";
import { runAnalysis } from "../src/analyze.js";
import { projectPaths, readAnalysis, runIndex } from "../src/index.js";
import type { LoadedLens } from "../src/loader.js";
import type { PluginManifest } from "../src/manifest.js";
import { coverageFor, notAnalysedOf, requiredFacetGaps, type CoverageFrontend } from "../src/capabilities.js";

const ts: CoverageFrontend = {
  id: "frontend-typescript",
  files: ["a.ts"],
  provides: ["structure", "calls"],
  capabilities: {
    "structure.extends": { level: "full" },
    "structure.implements": { level: "full" },
    "structure.overrides": { level: "partial", note: "abstract method overrides are not emitted" },
  },
};

const cpp: CoverageFrontend = {
  id: "frontend-cpp",
  files: ["a.cpp"],
  provides: ["structure", "calls"],
  capabilities: {
    "structure.extends": {
      level: "partial",
      note: "bases resolve by name; template, dependent and macro bases stay external",
    },
    "structure.implements": { level: "n/a" },
    "structure.overrides": { level: "none" },
  },
};

describe("coverageFor", () => {
  it("returns rows for a mixed TS + C++ set over needs and uses", () => {
    const lens = { needs: ["structure.extends", "structure.implements"], uses: ["structure.overrides"] };
    const rows = coverageFor(lens, [ts, cpp]);
    expect(rows).toEqual([
      { frontend: "frontend-typescript", feature: "structure.extends", level: "full" },
      { frontend: "frontend-typescript", feature: "structure.implements", level: "full" },
      {
        frontend: "frontend-typescript",
        feature: "structure.overrides",
        level: "partial",
        note: "abstract method overrides are not emitted",
      },
      {
        frontend: "frontend-cpp",
        feature: "structure.extends",
        level: "partial",
        note: "bases resolve by name; template, dependent and macro bases stay external",
      },
      { frontend: "frontend-cpp", feature: "structure.implements", level: "n/a" },
      { frontend: "frontend-cpp", feature: "structure.overrides", level: "none" },
    ]);
  });

  it("skips frontends with no files", () => {
    const empty: CoverageFrontend = { ...cpp, id: "frontend-empty", files: [] };
    const rows = coverageFor({ needs: ["structure.extends"] }, [empty]);
    expect(rows).toEqual([]);
  });

  it("marks an undeclared feature partial when the facet is provided, none otherwise", () => {
    const rows = coverageFor({ needs: ["calls.direct", "effects.io"] }, [ts]);
    expect(rows).toEqual([
      { frontend: "frontend-typescript", feature: "calls.direct", level: "partial", note: "capability not declared" },
      { frontend: "frontend-typescript", feature: "effects.io", level: "none" },
    ]);
  });

  it("returns undefined for a lens without needs", () => {
    expect(coverageFor({ uses: ["structure.extends"] }, [ts, cpp])).toBeUndefined();
    expect(coverageFor({}, [ts, cpp])).toBeUndefined();
  });

  it("de-duplicates a feature listed in both needs and uses", () => {
    const rows = coverageFor({ needs: ["structure.extends"], uses: ["structure.extends"] }, [ts]);
    expect(rows).toHaveLength(1);
  });
});

describe("notAnalysedOf", () => {
  it("returns nothing for undefined coverage", () => {
    expect(notAnalysedOf(undefined)).toEqual([]);
  });

  it("keeps only the none entries of mixed levels", () => {
    const rows = [
      { frontend: "frontend-typescript", feature: "structure.extends", level: "full" as const },
      { frontend: "frontend-cpp", feature: "structure.overrides", level: "none" as const },
      { frontend: "frontend-cpp", feature: "structure.extends", level: "partial" as const, note: "x" },
    ];
    expect(notAnalysedOf(rows)).toEqual([{ feature: "structure.overrides", frontend: "frontend-cpp" }]);
  });

  it("sorts entries and removes duplicates", () => {
    const rows = [
      { frontend: "frontend-cpp", feature: "structure.overrides", level: "none" as const },
      { frontend: "frontend-cpp", feature: "calls", level: "none" as const },
      { frontend: "frontend-cpp", feature: "calls", level: "none" as const },
      { frontend: "frontend-typescript", feature: "calls", level: "none" as const },
    ];
    expect(notAnalysedOf(rows)).toEqual([
      { feature: "calls", frontend: "frontend-cpp" },
      { feature: "calls", frontend: "frontend-typescript" },
      { feature: "structure.overrides", frontend: "frontend-cpp" },
    ]);
  });
});

describe("requiredFacetGaps", () => {
  const cppFacets: CoverageFrontend = {
    id: "frontend-cpp",
    files: ["a.cc"],
    provides: ["structure", "calls", "concurrency", "sync"],
  };
  const svFacets: CoverageFrontend = {
    id: "frontend-systemverilog",
    files: ["top.sv"],
    provides: ["structure", "calls", "effects"],
  };
  const lockOrderRequires = ["structure", "sync", "concurrency", "calls"];

  it("yields the row for a code frontend that lacks a required facet in a mixed project", () => {
    expect(requiredFacetGaps(lockOrderRequires, [cppFacets, svFacets])).toEqual([
      { feature: "concurrency not analysed", frontend: "frontend-systemverilog" },
      { feature: "sync not analysed", frontend: "frontend-systemverilog" },
    ]);
  });

  it("yields nothing for a single code frontend that provides the required facets", () => {
    expect(requiredFacetGaps(lockOrderRequires, [cppFacets])).toEqual([]);
  });

  it("ignores a frontend without the calls facet (build and manifest frontends)", () => {
    const bazel: CoverageFrontend = { id: "frontend-bazel", files: ["BUILD"], provides: ["packaging", "structure"] };
    expect(requiredFacetGaps(lockOrderRequires, [cppFacets, bazel])).toEqual([]);
  });

  it("ignores a frontend with no files", () => {
    const empty: CoverageFrontend = { ...svFacets, files: [] };
    expect(requiredFacetGaps(lockOrderRequires, [cppFacets, empty])).toEqual([]);
  });

  it("reads requires only, so an optional facet is never a gap", () => {
    expect(requiredFacetGaps(["structure", "calls"], [cppFacets, svFacets])).toEqual([]);
  });

  it("yields nothing for TypeScript + jsonschema when the lens requires structure and x-schema", () => {
    const jsonschema: CoverageFrontend = { id: "frontend-jsonschema", files: ["schema.json"], provides: ["x-schema"] };
    expect(requiredFacetGaps(["structure", "x-schema"], [ts, jsonschema])).toEqual([]);
  });

  it("never reports a facet provided only by a non-code frontend, even when a code frontend lacks it", () => {
    const jsonschema: CoverageFrontend = { id: "frontend-jsonschema", files: ["schema.json"], provides: ["x-schema"] };
    expect(requiredFacetGaps(["structure", "x-schema"], [ts, jsonschema])).not.toContainEqual({
      feature: "x-schema not analysed",
      frontend: "frontend-typescript",
    });
  });

  it("merges with the coverage rows, de-duplicated and sorted", () => {
    const coverage = [{ frontend: "frontend-systemverilog", feature: "calls.direct", level: "none" as const }];
    const gaps = requiredFacetGaps(lockOrderRequires, [cppFacets, svFacets]);
    expect(notAnalysedOf(coverage, [...gaps, ...gaps])).toEqual([
      { feature: "calls.direct", frontend: "frontend-systemverilog" },
      { feature: "concurrency not analysed", frontend: "frontend-systemverilog" },
      { feature: "sync not analysed", frontend: "frontend-systemverilog" },
    ]);
  });
});

describe("runAnalysis facet gaps", () => {
  const registry = createCoreRegistry();
  const doc: IRDocument = { nodes: [], edges: [], findings: [] } as unknown as IRDocument;
  const root: ProjectRoot = { path: "/tmp/none", name: "none", allowBuildTools: false };
  const lockOrder: Lens = {
    id: "lens-lock-order",
    title: "Lock order",
    requires: ["structure", "sync", "concurrency", "calls"],
    run: async () => ({ findings: [], metrics: {} }),
  };
  const loaded: LoadedLens = {
    manifest: { id: "lens-lock-order", version: "1.0.0", irVersion: "1" } as PluginManifest,
    dir: ".",
    lens: lockOrder,
  };
  const frontends: CoverageFrontend[] = [
    { id: "frontend-cpp", files: ["a.cc"], provides: ["structure", "calls", "concurrency", "sync"] },
    { id: "frontend-systemverilog", files: ["top.sv"], provides: ["structure", "calls", "effects"] },
  ];

  it("records nothing for a lens that is unavailable", async () => {
    // No facet is present in an empty document, so the lens is unavailable and must not carry facet gaps.
    const file = await runAnalysis({
      doc,
      registry,
      root,
      snapshot: "snap-1",
      lenses: [loaded],
      configs: {},
      tables: [],
      frontends,
    });
    const record = file.lenses.find((r) => r.id === "lens-lock-order");
    expect(record?.status).toBe("unavailable");
    expect(record?.facetGaps).toBeUndefined();
    expect(notAnalysedOf(record?.coverage, record?.facetGaps)).toEqual([]);
  });
});

describe("runIndex facet gaps in a mixed C++ and SystemVerilog project", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "..", "..", "..", "..");
  const SCRATCH = join(here, "..", ".insight-test", `facet-gaps-${process.pid}`);
  const project = join(SCRATCH, "mixed");
  let notAnalysed: { feature: string; frontend: string }[] | undefined;
  let cppNotAnalysed: { feature: string; frontend: string }[] | undefined;

  beforeAll(async () => {
    rmSync(SCRATCH, { recursive: true, force: true });
    cpSync(join(repoRoot, "samples", "lock-order-fixture"), project, { recursive: true });
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "top.sv"), "module top;\nendmodule\n");
    const report = await runIndex({
      projectPath: project,
      builtinRoot: repoRoot,
      userPluginDir: join(SCRATCH, "no-user-plugins"),
      full: true,
    });
    notAnalysed = report.lenses.find((l) => l.id === "lens-lock-order")?.notAnalysed;
    const analysis = readAnalysis(projectPaths(project), report.snapshot);
    cppNotAnalysed = analysis?.lenses.find((l) => l.id === "lens-lock-order")?.facetGaps?.filter(
      (g) => g.frontend === "frontend-cpp",
    );
  });

  afterAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
  });

  it("reports the systemverilog frontend as not analysing the lock-order lens's sync and concurrency facets", () => {
    expect(notAnalysed).toEqual([
      { feature: "concurrency not analysed", frontend: "frontend-systemverilog" },
      { feature: "sync not analysed", frontend: "frontend-systemverilog" },
    ]);
  });

  it("reports nothing for the C++ frontend, which provides every facet the lens requires", () => {
    expect(cppNotAnalysed).toEqual([]);
  });
});
