import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportProject, type ExportResult } from "../src/index.js";

const FIXED = [
  "project.json",
  "model.json",
  "lenses.json",
  "findings.json",
  "graph.json",
  "files.json",
  "flow-summary.json",
  "meta.json",
  "scope/@root/lenses.json",
  "scope/@root/arch.json",
];

/** A tiny TypeScript project: two files, one calling the other. */
function writeFixture(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0", private: true }));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true }, include: ["src"] }),
  );
  writeFileSync(join(dir, "src/main.ts"), `import { helper } from "./helper.js";\nexport function main(): number {\n  return helper() * 2;\n}\n`);
  writeFileSync(join(dir, "src/helper.ts"), `export function helper(): number {\n  return 21;\n}\n`);
}

const SCRATCH = mkdtempSync(join(tmpdir(), "insight-payloads-test-"));
const URL_SHOWN = "https://github.com/example/fixture";
const TIMEOUT = 120_000;

describe("exportProject files", () => {
  let result: ExportResult;
  const json = (rel: string): any => JSON.parse(result.files.get(rel) ?? "null");

  beforeAll(async () => {
    const root = join(SCRATCH, "fixture");
    writeFixture(root);
    result = await exportProject({ root, name: "fixture", url: URL_SHOWN, commit: "abc1234", home: join(SCRATCH, "home") });
  }, TIMEOUT);

  afterAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
  });

  it(
    "writes the contract's file names, with the lens results that have content",
    () => {
      const listing = json("scope/@root/lenses.json") as { lenses: { id: string; status: string; hasContent?: boolean }[] };
      const lensFiles = listing.lenses.filter((l) => l.status === "ok" && l.hasContent === true).map((l) => `scope/@root/${l.id}.json`);
      expect([...result.files.keys()].sort()).toEqual([...FIXED, ...lensFiles].sort());
    },
    TIMEOUT,
  );

  it(
    "project.json shows the project by its URL, with its snapshot",
    () => {
      const project = json("project.json");
      expect(project.project.name).toBe("fixture");
      expect(project.project.source).toEqual({ kind: "git", url: URL_SHOWN });
      expect(project.project.status).toBe("idle");
      expect(project.project.id).toMatch(/^[0-9a-f]{8}$/);
      expect(project.overview.snapshot.latest).toBe(true);
      expect(project.overview.snapshots.map((s: { id: string }) => s.id)).toEqual([project.overview.snapshot.id]);
      expect(project.overview.project).toEqual(project.project);
    },
    TIMEOUT,
  );

  it(
    "meta.json counts match graph.json",
    () => {
      const meta = json("meta.json");
      const graph = json("graph.json");
      expect(meta.commit).toBe("abc1234");
      expect(meta.files).toBe(json("files.json").length);
      expect(meta.nodes).toBeGreaterThan(0);
      expect(meta.nodes).toBe(graph.nodes.length);
      expect(meta.edges).toBe(graph.edges.length);
      expect(result.meta).toEqual(meta);
    },
    TIMEOUT,
  );

  it(
    "graph.json holds the snapshot's nodes, edges and incoming edge index",
    () => {
      const graph = json("graph.json");
      const project = json("project.json");
      expect(graph.snapshot).toBe(project.overview.snapshot.id);
      expect(Array.isArray(graph.nodes)).toBe(true);
      expect(Array.isArray(graph.edges)).toBe(true);
      expect(typeof graph.incoming).toBe("object");
      const edgeIndexes = Object.values(graph.incoming).flat() as number[];
      expect(edgeIndexes.every((i) => i >= 0 && i < graph.edges.length)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "scope/@root/lenses.json lists each lens of the root scope with its snapshot",
    () => {
      const listing = json("scope/@root/lenses.json");
      const graph = json("graph.json");
      expect(listing.snapshot).toBe(graph.snapshot);
      expect(Array.isArray(listing.lenses)).toBe(true);
      expect(listing.lenses.length).toBeGreaterThan(0);
      for (const row of listing.lenses) {
        expect(typeof row.id).toBe("string");
        expect(typeof row.title).toBe("string");
        expect(typeof row.status).toBe("string");
      }
    },
    TIMEOUT,
  );

  it("apps/export/src reaches no server: no fastify, no @insight/server main entry", () => {
    const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
    const sources = readdirSync(srcDir).filter((f) => f.endsWith(".ts") && statSync(join(srcDir, f)).isFile());
    expect(sources.length).toBeGreaterThan(0);
    const forbidden = /["'](fastify|@fastify\/[^"']*|@insight\/server)["']/;
    for (const f of sources) {
      expect(readFileSync(join(srcDir, f), "utf8"), f).not.toMatch(forbidden);
    }
  });
});
