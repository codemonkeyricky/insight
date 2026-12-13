import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { projectPaths, readAnalysis, runIndex } from "../src/index.js";
import { canonicalJson, sha256 } from "../src/util.js";

// Lens parity harness. Every corpus project is indexed in full mode into scratch, and each lens result is
// pinned as {status, findings, metrics, resultHash}. resultHash = sha256(canonicalJson(result)), so any change
// to a lens result (rows, spans, views, metrics) shows up here. Regenerate with UPDATE_GOLDEN=1 and review
// the diff. On a mismatch the full actual results are dumped to .insight-test/parity-out/.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..", "..");
const SCRATCH = join(here, "..", ".insight-test", "lens-parity");
const outDir = join(here, "..", ".insight-test", "parity-out");
const golden = join(here, "golden", "lens-parity.json");

// Corpus: [name, absolute source path]. The copy runs in scratch so no source tree gets an .insight/ directory.
const CORPUS: [string, string][] = [
  ["benchmark", join(repoRoot, "samples", "benchmark")],
  ["lock-order-fixture", join(repoRoot, "samples", "lock-order-fixture")],
  ["tiers-app", join(here, "fixtures", "tiers-app")],
  ["cmake-sample", join(here, "fixtures", "cmake-sample")],
  ["mixed-hierarchy", join(repoRoot, "samples", "mixed-hierarchy")],
];

interface LensSummary {
  status: string;
  findings: number;
  metrics: unknown;
  resultHash: string;
}
type Summary = Record<string, Record<string, LensSummary>>;

let summary: Summary = {};
let actual: Record<string, { id: string; status: string; result: unknown }[]> = {};

beforeAll(async () => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  for (const [name, source] of CORPUS) {
    const project = join(SCRATCH, name);
    cpSync(source, project, {
      recursive: true,
      filter: (src) => !/[\\/]\.insight([\\/]|$)/.test(src),
    });
    const report = await runIndex({
      projectPath: project,
      builtinRoot: repoRoot,
      userPluginDir: join(SCRATCH, "no-user-plugins"),
      full: true,
    });
    const analysis = readAnalysis(projectPaths(project), report.snapshot);
    const lenses = [...(analysis?.lenses ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    actual[name] = lenses.map((l) => ({ id: l.id, status: l.status, result: l.result ?? null }));
    summary[name] = Object.fromEntries(
      lenses.map((l) => [
        l.id,
        {
          status: l.status,
          findings: l.result?.findings.length ?? 0,
          metrics: l.result?.metrics ?? {},
          resultHash: sha256(canonicalJson(l.result ?? null)),
        },
      ]),
    );
  }
  if (process.env.UPDATE_GOLDEN === "1") writeFileSync(golden, JSON.stringify(summary, null, 2) + "\n");
  // Five full indexes take about 23 s, well over the default 10 s hook limit, so the timeout is set explicitly.
}, 180_000);

afterAll(() => {
  // Remove only this suite's scratch, since the other core suites run in parallel workers.
  rmSync(SCRATCH, { recursive: true, force: true });
});

describe("lens parity harness", () => {
  it("covers every corpus project with its lenses", () => {
    for (const [name] of CORPUS) {
      expect(Object.keys(summary[name] ?? {}).length, `lenses for ${name}`).toBeGreaterThan(0);
    }
  });

  it("matches the reviewed golden", () => {
    if (!existsSync(golden)) throw new Error("golden missing: run UPDATE_GOLDEN=1 pnpm vitest run test/lens-parity.test.ts");
    const expected = JSON.parse(readFileSync(golden, "utf8")) as Summary;
    if (canonicalJson(summary) !== canonicalJson(expected)) {
      mkdirSync(outDir, { recursive: true });
      for (const [name, lenses] of Object.entries(actual)) {
        writeFileSync(join(outDir, `${name}.json`), JSON.stringify(lenses, null, 2) + "\n");
      }
      writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
    }
    expect(summary).toEqual(expected);
  });
});
