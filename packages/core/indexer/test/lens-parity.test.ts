import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { projectPaths, readAnalysis, runIndex, type AnalysisView } from "../src/index.js";
import { canonicalJson, sha256 } from "../src/util.js";

// Lens parity harness. Every corpus project is indexed in full mode into scratch, and each lens result is
// pinned as {status, findings, metrics, resultHash}. resultHash = sha256(canonicalJson(result)), so any change
// to a lens result (rows, spans, views, metrics) shows up here. Regenerate with UPDATE_GOLDEN=1 and review
// the diff. On a mismatch the full actual results are dumped to .insight-test/parity-out/.
//
// Differential: every project is also indexed with analysisView "legacy" (the whole document), and each lens
// result must deep-equal the one from the table view. PARITY_SELF=1 adds Insight's own repo to the differential
// check only; it has no golden.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..", "..");
const SCRATCH = join(here, "..", ".insight-test", "lens-parity");
const outDir = join(here, "..", ".insight-test", "parity-out");
const golden = join(here, "golden", "lens-parity.json");
const PARITY_SELF = process.env.PARITY_SELF === "1";

// Corpus: [name, absolute source path]. The copy runs in scratch so no source tree gets an .insight/ directory.
const CORPUS: [string, string][] = [
  ["benchmark", join(repoRoot, "samples", "benchmark")],
  ["lock-order-fixture", join(repoRoot, "samples", "lock-order-fixture")],
  ["tiers-app", join(here, "fixtures", "tiers-app")],
  ["cmake-sample", join(here, "fixtures", "cmake-sample")],
  ["mixed-hierarchy", join(repoRoot, "samples", "mixed-hierarchy")],
  ["python-pilot", join(repoRoot, "samples", "python-pilot")],
];

// Insight itself. Its own dependencies, build output, git data and test scratch stay out of the copy.
const SELF_SKIP = /[\\/](\.insight|\.insight-test|\.git|\.claude|node_modules|dist)([\\/]|$)/;

interface LensSummary {
  status: string;
  findings: number;
  metrics: unknown;
  resultHash: string;
}
type Summary = Record<string, Record<string, LensSummary>>;
interface LensRun {
  id: string;
  status: string;
  reason: string | null;
  result: unknown;
}
interface Indexed {
  snapshot: string;
  lenses: LensRun[];
}

let summary: Summary = {};
let actual: Record<string, LensRun[]> = {};
/** Results from the legacy view, by project name, compared against the table view in the differential test. */
let legacy: Record<string, Indexed> = {};

function copyProject(root: string, name: string, source: string, filter: (src: string) => boolean): string {
  const project = join(root, name);
  cpSync(source, project, { recursive: true, filter: (src) => !filter(src) });
  return project;
}

// The benchmark golden pins the pre-Python baseline, so the Python files in samples/benchmark are left out of its
// copy. python-pilot pins Python, so it is not skipped.
const CORPUS_SKIP = (src: string): boolean =>
  /[\\/]\.insight([\\/]|$)/.test(src) || (/[\\/]samples[\\/]benchmark[\\/]/.test(src) && src.endsWith(".py"));

/** Indexes one project in full mode with the given analysis view and state dir, and lists its lenses by id. */
async function indexWith(project: string, view: AnalysisView | undefined, stateDir?: string): Promise<Indexed> {
  const report = await runIndex({
    projectPath: project,
    builtinRoot: repoRoot,
    userPluginDir: join(SCRATCH, "no-user-plugins"),
    full: true,
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(view !== undefined ? { analysisView: view } : {}),
  });
  const analysis = readAnalysis(projectPaths(project, stateDir), report.snapshot);
  const lenses = [...(analysis?.lenses ?? [])]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((l) => ({ id: l.id, status: l.status, reason: l.reason ?? null, result: l.result ?? null }));
  return { snapshot: report.snapshot, lenses };
}

beforeAll(async () => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  for (const [name, source] of CORPUS) {
    const project = copyProject(SCRATCH, name, source, CORPUS_SKIP);
    const tables = await indexWith(project, undefined);
    actual[name] = tables.lenses.map((l) => ({ id: l.id, status: l.status, reason: l.reason, result: l.result }));
    summary[name] = Object.fromEntries(
      tables.lenses.map((l) => [
        l.id,
        {
          status: l.status,
          findings: (l.result as { findings?: unknown[] } | null)?.findings?.length ?? 0,
          metrics: (l.result as { metrics?: unknown } | null)?.metrics ?? {},
          resultHash: sha256(canonicalJson(l.result ?? null)),
        },
      ]),
    );
    // The same project again, with the legacy view and its own state dir.
    legacy[name] = await indexWith(project, "legacy", join(SCRATCH, `${name}-legacy-state`));
  }
  if (process.env.UPDATE_GOLDEN === "1") writeFileSync(golden, JSON.stringify(summary, null, 2) + "\n");
  // Five full indexes take about 23 s, well over the default 10 s hook limit, so the timeout is set explicitly.
  // The legacy pass doubles that work.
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

  it("gives the legacy view and the table view the same results, lens by lens", () => {
    for (const [name] of CORPUS) {
      const legacyRun = legacy[name];
      expect(legacyRun, `legacy run for ${name}`).toBeDefined();
      expect(legacyRun!.lenses, `lenses for ${name}`).toEqual(actual[name]);
    }
  });
});

describe.skipIf(!PARITY_SELF)("PARITY_SELF: Insight's own repo, legacy against tables", () => {
  let self: { tables: Indexed; legacy: Indexed } | undefined;
  // Outside the repo: a copy cannot go into a subdirectory of its own source.
  const selfRoot = mkdtempSync(join(tmpdir(), "insight-parity-self-"));

  afterAll(() => {
    rmSync(selfRoot, { recursive: true, force: true });
  });

  beforeAll(async () => {
    const project = copyProject(selfRoot, "insight-self", repoRoot, (src) => SELF_SKIP.test(src));
    const tables = await indexWith(project, undefined, join(SCRATCH, "insight-self-tables-state"));
    const legacyRun = await indexWith(project, "legacy", join(SCRATCH, "insight-self-legacy-state"));
    self = { tables, legacy: legacyRun };
  }, 900_000);

  it("gives the legacy view and the table view the same results, lens by lens", () => {
    expect(self).toBeDefined();
    expect(self!.legacy.lenses).toEqual(self!.tables.lenses);
  });
});
