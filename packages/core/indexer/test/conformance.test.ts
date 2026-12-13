import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IRRecord } from "@insight/ir";
import { projectPaths, readSnapshot, runIndex } from "../src/index.js";

// Conformance cases live in conformance/cases/<case>/. Each case has a case.json (the feature and the expected
// edges, with normalised ids) and one frontend-<id>/ folder per frontend that must produce them. See
// conformance/README.md for the format, the normalisation and the gate.
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..", "..");
const casesRoot = join(repoRoot, "conformance", "cases");
// Scratch lives inside this package and is removed after the tests.
const SCRATCH = join(here, "..", ".insight-test", "conformance");
const CASE_TIMEOUT_MS = 60_000;

interface ExpectedEdge {
  kind: string;
  from: string;
  to: string;
  attrs: Record<string, unknown>;
}
interface CaseFile {
  feature: string;
  expect: ExpectedEdge[];
}
interface LoadedCase {
  name: string;
  dir: string;
  file: CaseFile;
  frontends: string[];
}
interface NormalisedEdge {
  kind: string;
  from: string;
  to: string;
  attrs: Record<string, unknown>;
}
type RawTarget = string | { unresolved: { scheme: string; text: string } } | { candidates: string[] };

/** `file#qname` becomes `stem.qname`; a file id without `#` becomes its stem (basename without extension). */
export function normaliseId(id: string): string {
  const hash = id.indexOf("#");
  const file = hash < 0 ? id : id.slice(0, hash);
  const stem = basename(file).replace(/\.[^./]*$/, "");
  return hash < 0 ? stem : `${stem}.${id.slice(hash + 1)}`;
}

/** An unresolved target becomes `?` + its text; a candidate set becomes its first candidate, normalised. */
export function normaliseTarget(t: RawTarget): string {
  if (typeof t === "string") return normaliseId(t);
  if ("unresolved" in t) return `?${t.unresolved.text}`;
  return normaliseTarget(t.candidates[0]);
}

function keyOf(e: { kind: string; from: string; to: string }): string {
  return `${e.kind}|${e.from}|${e.to}`;
}

function featureEdges(records: IRRecord[], feature: string): NormalisedEdge[] {
  const out: NormalisedEdge[] = [];
  for (const r of records) {
    if (!("edge" in r) || r.edge.kind !== feature) continue;
    out.push({
      kind: r.edge.kind,
      from: normaliseId(r.edge.from),
      to: normaliseTarget(r.edge.to as RawTarget),
      attrs: r.edge.attrs ?? {},
    });
  }
  return out;
}

function loadCases(): LoadedCase[] {
  return readdirSync(casesRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((name) => {
      const dir = join(casesRoot, name);
      const file = JSON.parse(readFileSync(join(dir, "case.json"), "utf8")) as CaseFile;
      const frontends = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name.startsWith("frontend-"))
        .map((e) => e.name)
        .sort();
      return { name, dir, file, frontends };
    });
}

const cases = loadCases();

beforeAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
});

afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

describe("conformance cases", () => {
  for (const c of cases) {
    for (const frontend of c.frontends) {
      it(`${c.name} / ${frontend}`, async () => {
        const project = join(SCRATCH, c.name, frontend);
        cpSync(join(c.dir, frontend), project, { recursive: true });
        const report = await runIndex({
          projectPath: project,
          builtinRoot: repoRoot,
          userPluginDir: join(SCRATCH, "no-user-plugins"),
          full: true,
        });
        const ran = report.frontends.find((f) => f.id === frontend);
        expect(
          ran?.files ?? 0,
          `${frontend} did not cover any files; skipped: ${JSON.stringify(report.skipped)}`,
        ).toBeGreaterThan(0);

        const records = readSnapshot(projectPaths(project), report.snapshot);
        const actual = featureEdges(records, c.file.feature);

        // Compare as sets on kind|from|to: the same keys, no more and no fewer.
        const actualKeys = [...new Set(actual.map(keyOf))].sort();
        const expectedKeys = [...new Set(c.file.expect.map(keyOf))].sort();
        expect(actualKeys, `${c.name} / ${frontend} edge set`).toEqual(expectedKeys);

        // Each expected edge must have a match whose attrs contain every expected attr.
        for (const exp of c.file.expect) {
          const matches = actual.filter((a) => keyOf(a) === keyOf(exp)).map((a) => a.attrs);
          expect(matches, `${keyOf(exp)} attrs`).toContainEqual(expect.objectContaining(exp.attrs));
        }
      }, CASE_TIMEOUT_MS);
    }
  }
});

// Gate: every full capability claim in a frontend manifest needs a case that tests that feature on that frontend.
describe("full capability claims have a conformance case", () => {
  const frontendRoot = join(repoRoot, "packages", "frontend");
  const dirs = readdirSync(frontendRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const dir of dirs) {
    const manifestPath = join(frontendRoot, dir, "insight-plugin.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      id: string;
      capabilities?: Record<string, { level?: string }>;
    };
    for (const [feature, cap] of Object.entries(manifest.capabilities ?? {})) {
      if (cap.level !== "full") continue;
      it(`full claim ${manifest.id} ${feature} has a case`, () => {
        const covered = cases.some((c) => c.file.feature === feature && c.frontends.includes(manifest.id));
        expect(covered, `full claim ${manifest.id} ${feature} has no conformance case`).toBe(true);
      });
    }
  }
});
