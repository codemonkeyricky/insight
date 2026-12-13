import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CORE_FEATURES, type CoreFeatureId } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("CORE_FEATURES", () => {
  it("equals the root kinds of schema/core.kinds.json, in file order", () => {
    const kinds = JSON.parse(readFileSync(join(here, "..", "schema", "core.kinds.json"), "utf8")) as {
      kind: string;
      extends?: string;
    }[];
    const roots = kinds.filter((k) => k.extends === undefined).map((k) => k.kind);
    expect(roots.length).toBeGreaterThan(0);
    expect([...CORE_FEATURES]).toEqual(roots);
  });

  it("types every entry as a CoreFeatureId", () => {
    const first: CoreFeatureId = CORE_FEATURES[0];
    expect(first).toBe("structure.package");
  });
});
