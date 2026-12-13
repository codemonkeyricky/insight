// Node-only: writes and reads feature tables under a directory (<state>/features). Browser and hosted runs build tables in memory and never call this.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, writeFileAtomic } from "../util.js";
import { tableText, type FeatureOn, type FeatureRow, type FeatureTable } from "./tables.js";

export interface FeatureManifestEntry {
  hash: string;
  rows: number;
  facet: string;
  on: FeatureOn;
  columns: string[];
}

/** <dir>/snapshots/<snapshot>.json: which tables a snapshot uses, by table id. */
export interface FeatureManifest {
  schema: 1;
  snapshot: string;
  tables: Record<string, FeatureManifestEntry>;
}

const snapshotPath = (dir: string, snapshot: string): string => join(dir, "snapshots", `${snapshot}.json`);
const tablePath = (dir: string, hash: string): string => join(dir, "tables", `${hash}.ndjson`);

/**
 * Writes the tables and the snapshot manifest. Idempotent: a table file is written only when no file with its hash
 * exists, and the manifest only when `snapshots/<snapshot>.json` is absent. Returns the manifest on disk.
 */
export function writeFeatures(dir: string, snapshot: string, tables: readonly FeatureTable[]): FeatureManifest {
  for (const table of tables) {
    const file = tablePath(dir, table.hash);
    if (!existsSync(file)) writeFileAtomic(file, tableText(table.rows));
  }
  const manifestFile = snapshotPath(dir, snapshot);
  if (existsSync(manifestFile)) return readFeatureManifest(dir, snapshot);
  const manifest: FeatureManifest = { schema: 1, snapshot, tables: {} };
  for (const table of tables) {
    manifest.tables[table.id] = {
      hash: table.hash,
      rows: table.rows.length,
      facet: table.facet,
      on: table.on,
      columns: [...table.columns],
    };
  }
  writeFileAtomic(manifestFile, canonicalJson(manifest));
  return manifest;
}

export function readFeatureManifest(dir: string, snapshot: string): FeatureManifest {
  return JSON.parse(readFileSync(snapshotPath(dir, snapshot), "utf8")) as FeatureManifest;
}

/** The rows of one table file, parsed from its NDJSON text. */
export function readTable(dir: string, hash: string): FeatureRow[] {
  const text = readFileSync(tablePath(dir, hash), "utf8");
  if (text === "") return [];
  return text.split("\n").map((line) => JSON.parse(line) as FeatureRow);
}

/**
 * Removes every snapshot manifest not in `keep`, then every table file that no remaining manifest references.
 */
export function pruneFeatures(dir: string, keep: readonly string[]): void {
  const kept = new Set(keep);
  const referenced = new Set<string>();
  const snapshotsDir = join(dir, "snapshots");
  if (existsSync(snapshotsDir)) {
    for (const file of readdirSync(snapshotsDir)) {
      if (!file.endsWith(".json")) continue;
      const snapshot = file.slice(0, -".json".length);
      if (!kept.has(snapshot)) {
        rmSync(join(snapshotsDir, file), { force: true });
        continue;
      }
      const manifest = JSON.parse(readFileSync(join(snapshotsDir, file), "utf8")) as FeatureManifest;
      for (const entry of Object.values(manifest.tables)) referenced.add(entry.hash);
    }
  }
  const tablesDir = join(dir, "tables");
  if (existsSync(tablesDir)) {
    for (const file of readdirSync(tablesDir)) {
      if (!file.endsWith(".ndjson")) continue;
      if (!referenced.has(file.slice(0, -".ndjson".length))) rmSync(join(tablesDir, file), { force: true });
    }
  }
}
