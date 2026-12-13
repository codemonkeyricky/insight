// Node-only: writes and reads feature tables under a directory (<state>/features). Browser and hosted runs build tables in memory and never call this.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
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
 * exists. The manifest is rewritten only when its content differs (a kind-registry change regroups tables under the
 * same snapshot id). Returns the manifest on disk.
 */
export function writeFeatures(dir: string, snapshot: string, tables: readonly FeatureTable[]): FeatureManifest {
  const now = new Date();
  for (const table of tables) {
    const file = tablePath(dir, table.hash);
    if (existsSync(file)) {
      // A reused table counts as freshly used, so the prune grace period covers it.
      try {
        utimesSync(file, now, now);
        continue;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    writeFileAtomic(file, tableText(table.rows));
  }
  const manifestFile = snapshotPath(dir, snapshot);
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
  const text = canonicalJson(manifest);
  if (existsSync(manifestFile) && readFileSync(manifestFile, "utf8") === text) return manifest;
  writeFileAtomic(manifestFile, text);
  return manifest;
}

/** Table files younger than this are kept by pruneFeatures: a concurrent run may have written them before its manifest. */
export const PRUNE_GRACE_MS = 10 * 60 * 1000;

export interface PruneOptions {
  /** True for a snapshot that still exists on disk; its manifest is kept even when not in `keep`. */
  isLive?: (snapshot: string) => boolean;
  /** Table files modified within this many ms are kept. */
  graceMs?: number;
  /** The clock for graceMs; defaults to Date.now(). */
  now?: number;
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
 * Removes every snapshot manifest not in `keep` and not live, then every table file that no remaining manifest
 * references, except table files modified within `graceMs`.
 */
export function pruneFeatures(dir: string, keep: readonly string[], opts: PruneOptions = {}): void {
  const kept = new Set(keep);
  const referenced = new Set<string>();
  const snapshotsDir = join(dir, "snapshots");
  if (existsSync(snapshotsDir)) {
    for (const file of readdirSync(snapshotsDir)) {
      if (!file.endsWith(".json")) continue;
      const snapshot = file.slice(0, -".json".length);
      if (!(kept.has(snapshot) || opts.isLive?.(snapshot) === true)) {
        rmSync(join(snapshotsDir, file), { force: true });
        continue;
      }
      const manifest = JSON.parse(readFileSync(join(snapshotsDir, file), "utf8")) as FeatureManifest;
      for (const entry of Object.values(manifest.tables)) referenced.add(entry.hash);
    }
  }
  const tablesDir = join(dir, "tables");
  const now = opts.now ?? Date.now();
  if (existsSync(tablesDir)) {
    for (const file of readdirSync(tablesDir)) {
      if (!file.endsWith(".ndjson")) continue;
      if (referenced.has(file.slice(0, -".ndjson".length))) continue;
      const path = join(tablesDir, file);
      const graceMs = opts.graceMs ?? 0;
      if (graceMs > 0) {
        // A concurrent run may have deleted the file after readdirSync listed it.
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat === undefined) continue;
        if (stat.mtimeMs > now - graceMs) continue;
      }
      rmSync(path, { force: true });
    }
  }
}
