import { describe, expect, it } from "vitest";
import { coverageFor, type CoverageFrontend } from "../src/capabilities.js";
import { notAnalysedOf } from "../src/capabilities.js";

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
