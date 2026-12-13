import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IRDocument, IRFinding, IRNode } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import type { Lens } from "@insight/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declaredTables, runAnalysis } from "../src/analyze.js";
import type { LoadedLens } from "../src/loader.js";
import type { PluginManifest } from "../src/manifest.js";
import { buildTables, tablesToDoc, tableIdOf, type FeatureTable } from "../src/features/tables.js";
import { pruneFeatures, readFeatureManifest, readTable, writeFeatures } from "../src/features/filestore.js";

const registry = createCoreRegistry();
const provenance = { frontend: "test", confidence: "exact" as const };

function node(id: string, kind: string, facet: string, line: number, attrs: Record<string, unknown> = {}): IRNode {
  return {
    id,
    facet,
    kind,
    attrs,
    span: { file: "src/a.ts", start: [line, 0], end: [line, 8] },
    provenance,
  };
}

function finding(message: string, line: number): IRFinding {
  return { severity: "warning", message, span: { file: "src/a.ts", start: [line, 0], end: [line, 4] } };
}

// sync.rwlock-acquire extends sync.lock-acquire, so it belongs in the sync.lock-acquire table.
// sync.semaphore has no ancestors, so it is its own table.
function fixture(lockLine = 1): IRDocument {
  return {
    nodes: [
      node("a.ts#f/lock/1", "sync.lock-acquire", "sync", lockLine, { lock: "a", mode: "exclusive" }),
      node("a.ts#f/rw/2", "sync.rwlock-acquire", "sync", 2, { lock: "b", mode: "shared" }),
      node("a.ts#f/sem/3", "sync.semaphore", "sync", 3, { count: 2 }),
    ],
    edges: [],
    findings: [finding("held too long", 4)],
  };
}

function byId(tables: readonly FeatureTable[]): Map<string, FeatureTable> {
  return new Map(tables.map((table) => [table.id, table]));
}

// sync.lock-acquire has one row with the registered facet and one with another facet, so its root is split.
// x-ghost is unregistered and is used as both a node and an edge, so its root is split by role.
function splitDoc(): IRDocument {
  return {
    nodes: [
      node("a.ts#f/lock/1", "sync.lock-acquire", "sync", 1, { lock: "a", mode: "exclusive" }),
      node("a.ts#f/lock/2", "sync.lock-acquire", "data", 2, { lock: "b", mode: "shared" }),
      node("a.ts#f/ghost/3", "x-ghost", "sync", 3),
    ],
    edges: [
      {
        from: "a.ts#f/ghost/3",
        to: "a.ts#f/lock/1",
        facet: "sync",
        kind: "x-ghost",
        span: { file: "src/a.ts", start: [3, 0], end: [3, 8] },
        provenance,
      },
    ],
    findings: [finding("held too long", 4)],
  };
}

/** A lens that needs the sync.lock-acquire root and lists the ids of its rows, sorted. */
function locksLens(): Lens {
  return {
    id: "locks",
    title: "Locks",
    requires: [],
    needs: ["sync.lock-acquire"],
    async run(view) {
      const ids = view
        .nodes({ kind: "sync.lock-acquire" })
        .map((n) => n.id)
        .sort();
      return {
        findings: ids.map((id) => ({
          severity: "info" as const,
          message: id,
          span: { file: "src/a.ts", start: [1, 0] as [number, number], end: [1, 4] as [number, number] },
          lens: "locks",
          id: "",
        })),
        views: [],
        metrics: { rows: ids.length },
      };
    },
  };
}

describe("feature tables", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "features-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("puts a subkind in its root's table", () => {
    expect(tableIdOf("sync.rwlock-acquire", registry)).toBe("sync.lock-acquire");
    expect(tableIdOf("sync.lock-acquire", registry)).toBe("sync.lock-acquire");

    const tables = byId(buildTables(fixture(), registry));
    const rootTable = tables.get("sync.lock-acquire");
    expect(rootTable?.rows.map((row) => (row as IRNode).id)).toEqual(["a.ts#f/lock/1", "a.ts#f/rw/2"]);
    expect(tables.has("sync.rwlock-acquire")).toBe(false);
    expect(tables.get("finding")?.on).toBe("finding");
  });

  it("gives the same hashes on every build", () => {
    const first = buildTables(fixture(), registry);
    const second = buildTables(fixture(), registry);
    expect(second.map((table) => [table.id, table.hash])).toEqual(first.map((table) => [table.id, table.hash]));
    for (const table of first) expect(table.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes only the hash of the table whose row moved", () => {
    const before = byId(buildTables(fixture(1), registry));
    const after = byId(buildTables(fixture(9), registry));
    expect(after.get("sync.lock-acquire")?.hash).not.toBe(before.get("sync.lock-acquire")?.hash);
    expect(after.get("sync.semaphore")?.hash).toBe(before.get("sync.semaphore")?.hash);
    expect(after.get("finding")?.hash).toBe(before.get("finding")?.hash);
  });

  it("splits a root whose rows disagree on facet or role, drops no row, and never throws", () => {
    const doc = splitDoc();
    let tables: FeatureTable[] = [];
    expect(() => {
      tables = buildTables(doc, registry);
    }).not.toThrow();

    const ids = tables.map((table) => table.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "finding",
      "sync.lock-acquire~node~data",
      "sync.lock-acquire~node~sync",
      "x-ghost~edge~sync",
      "x-ghost~node~sync",
    ]);

    const back = tablesToDoc(tables);
    expect(back.nodes.map((n) => n.id).sort()).toEqual(doc.nodes.map((n) => n.id).sort());
    expect(back.edges).toEqual(doc.edges);
    expect(back.findings).toEqual(doc.findings);
  });

  it("selects every split table of a root for a lens that needs that root", () => {
    const tables = buildTables(splitDoc(), registry);
    const selected = declaredTables(locksLens(), tables).map((table) => table.id);
    expect(selected).toEqual(["sync.lock-acquire~node~data", "sync.lock-acquire~node~sync"]);
  });

  it("gives a needs lens the same view with the table view as with the legacy view, mismatched facet included", async () => {
    const loaded: LoadedLens = {
      manifest: { id: "locks", version: "1.0.0", irVersion: "1" } as PluginManifest,
      dir: ".",
      lens: locksLens(),
    };
    const input = {
      doc: splitDoc(),
      registry,
      root: { path: dir, name: "fixture", allowBuildTools: false },
      snapshot: "snap-1",
      lenses: [loaded],
      configs: {},
    };
    const tables = await runAnalysis({ ...input, view: "tables" });
    const legacy = await runAnalysis({ ...input, view: "legacy" });

    expect(legacy.lenses[0]?.status).toBe("ok");
    expect(tables.lenses[0]?.status).toBe("ok");
    expect(tables.lenses[0]?.result).toEqual(legacy.lenses[0]?.result);
    expect(tables.lenses[0]?.result?.metrics).toEqual({ rows: 2 });
  });

  it("round-trips a written snapshot through the file store", () => {
    const tables = buildTables(fixture(), registry);
    const written = writeFeatures(dir, "snap-1", tables);
    expect(readFeatureManifest(dir, "snap-1")).toEqual(written);
    expect(written.tables["sync.lock-acquire"]).toEqual({
      hash: byId(tables).get("sync.lock-acquire")?.hash,
      rows: 2,
      facet: "sync",
      on: "node",
      columns: byId(tables).get("sync.lock-acquire")?.columns,
    });
    for (const table of tables) {
      expect(readTable(dir, table.hash)).toEqual(table.rows);
    }
    expect(tablesToDoc(tables)).toEqual(fixture());
  });

  it("rewrites nothing on a second write", () => {
    const tables = buildTables(fixture(), registry);
    writeFeatures(dir, "snap-1", tables);
    const manifest = join(dir, "snapshots", "snap-1.json");
    const tableFiles = tables.map((table) => join(dir, "tables", `${table.hash}.ndjson`));
    const past = new Date("2001-01-01T00:00:00Z");
    utimesSync(manifest, past, past);

    const marker = "NO-REWRITE-MARKER";
    for (const file of tableFiles) writeFileSync(file, marker);

    writeFeatures(dir, "snap-1", tables);
    expect(statSync(manifest).mtime.getTime()).toBe(past.getTime());
    for (const file of tableFiles) expect(readFileSync(file, "utf8")).toBe(marker);
  });

  it("prunes tables that no remaining snapshot references", () => {
    const old = buildTables(fixture(1), registry);
    const current = buildTables(fixture(9), registry);
    writeFeatures(dir, "snap-old", old);
    writeFeatures(dir, "snap-new", current);

    pruneFeatures(dir, ["snap-new"]);

    expect(() => readFeatureManifest(dir, "snap-old")).toThrow();
    expect(() => readTable(dir, byId(old).get("sync.lock-acquire")!.hash)).toThrow();
    expect(readTable(dir, byId(current).get("sync.lock-acquire")!.hash)).toEqual(byId(current).get("sync.lock-acquire")!.rows);
    expect(readFeatureManifest(dir, "snap-new").snapshot).toBe("snap-new");
  });

  it("keeps a manifest whose snapshot is live", () => {
    writeFeatures(dir, "snap-1", buildTables(fixture(1), registry));
    writeFeatures(dir, "snap-2", buildTables(fixture(9), registry));

    pruneFeatures(dir, ["snap-2"], { isLive: (s) => s === "snap-1" });

    expect(readFeatureManifest(dir, "snap-1").snapshot).toBe("snap-1");
    expect(readFeatureManifest(dir, "snap-2").snapshot).toBe("snap-2");
  });

  it("keeps unreferenced tables inside the grace period", () => {
    const tables = buildTables(fixture(1), registry);
    writeFeatures(dir, "snap-1", tables);
    const tableFiles = tables.map((table) => join(dir, "tables", `${table.hash}.ndjson`));

    pruneFeatures(dir, [], { graceMs: 60000 });
    expect(() => readFeatureManifest(dir, "snap-1")).toThrow();
    for (const file of tableFiles) expect(statSync(file).isFile()).toBe(true);

    pruneFeatures(dir, [], { graceMs: 60000, now: Date.now() + 120000 });
    for (const file of tableFiles) expect(() => statSync(file)).toThrow();
  });

  it("keeps an old table that a later write reuses, through a following prune", () => {
    const tables = buildTables(fixture(1), registry);
    writeFeatures(dir, "snap-1", tables);
    const tableFiles = tables.map((table) => join(dir, "tables", `${table.hash}.ndjson`));
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    for (const file of tableFiles) utimesSync(file, hourAgo, hourAgo);

    writeFeatures(dir, "snap-2", tables);
    pruneFeatures(dir, [], { graceMs: 10 * 60 * 1000 });

    expect(() => readFeatureManifest(dir, "snap-2")).toThrow();
    for (const file of tableFiles) expect(statSync(file).isFile()).toBe(true);
  });

  it("does not throw when a listed table disappears before it is stat'ed", () => {
    // A dangling symlink is listed by readdirSync but fails stat with ENOENT, like a file deleted by a concurrent run.
    const gone = join(dir, "tables", `${"0".repeat(16)}.ndjson`);
    mkdirSync(join(dir, "tables"), { recursive: true });
    symlinkSync(join(dir, "missing-target"), gone);

    expect(() => pruneFeatures(dir, [], { graceMs: 10 * 60 * 1000 })).not.toThrow();
  });

  it("rewrites the manifest when the tables change", () => {
    const first = writeFeatures(dir, "snap-1", buildTables(fixture(1), registry));
    const changed = buildTables(fixture(9), registry);
    const second = writeFeatures(dir, "snap-1", changed);

    expect(second).not.toEqual(first);
    expect(readFeatureManifest(dir, "snap-1")).toEqual(second);
    for (const table of changed) expect(second.tables[table.id]?.hash).toBe(table.hash);
  });
});
