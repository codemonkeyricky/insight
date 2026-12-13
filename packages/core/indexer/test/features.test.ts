import { mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IRDocument, IRFinding, IRNode } from "@insight/ir";
import { createCoreRegistry } from "@insight/ir/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
    const files = [
      join(dir, "snapshots", "snap-1.json"),
      ...tables.map((table) => join(dir, "tables", `${table.hash}.ndjson`)),
    ];
    const past = new Date("2001-01-01T00:00:00Z");
    for (const file of files) utimesSync(file, past, past);

    writeFeatures(dir, "snap-1", tables);
    for (const file of files) expect(statSync(file).mtime.getTime()).toBe(past.getTime());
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
});
