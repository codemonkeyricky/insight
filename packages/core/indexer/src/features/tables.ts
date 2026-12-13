// Browser-safe: builds feature tables from an IR document in memory. Node-only file I/O lives in filestore.ts.
import type { IRDocument, IREdge, IRFinding, IRNode, KindRegistry } from "@insight/ir";
import { canonicalJson, compareStrings, sha256 } from "../util.js";

export type FeatureRow = IRNode | IREdge | IRFinding;
export type FeatureOn = "node" | "edge" | "finding";

/** Table id for findings. Findings carry no kind or facet, so they always go here. */
export const FINDING_TABLE = "finding";

export interface FeatureTable {
  /** The last ancestor of the row's kind (its root), or the kind itself; FINDING_TABLE for findings. */
  id: string;
  /** Facet shared by every row in the table. Findings use FINDING_TABLE. */
  facet: string;
  on: FeatureOn;
  /** Rows in document order. */
  rows: FeatureRow[];
  /** sha256 of tableText(rows). Positions are part of the rows, so a moved span changes the hash. */
  hash: string;
  /** Sorted union of the rows' top-level keys plus attrs.<k> for each attrs key. Report-only. */
  columns: string[];
}

/** The table id for a kind: its root (last ancestor), or the kind itself when it has no ancestors. */
export function tableIdOf(kind: string, registry: KindRegistry): string {
  const ancestors = registry.ancestors(kind);
  return ancestors[ancestors.length - 1] ?? kind;
}

/** The table file text: canonicalJson of each row, joined by "\n". */
export function tableText(rows: readonly FeatureRow[]): string {
  return rows.map((row) => canonicalJson(row)).join("\n");
}

function columnsOf(rows: readonly FeatureRow[]): string[] {
  const columns = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) columns.add(key);
    const attrs = (row as { attrs?: unknown }).attrs;
    if (attrs !== null && typeof attrs === "object" && !Array.isArray(attrs)) {
      for (const key of Object.keys(attrs)) columns.add(`attrs.${key}`);
    }
  }
  return [...columns].sort(compareStrings);
}

/** Partitions a document into tables, sorted by id. Rows keep their document order inside each table. */
export function buildTables(doc: IRDocument, registry: KindRegistry): FeatureTable[] {
  const groups = new Map<string, { on: FeatureOn; facet: string; rows: FeatureRow[] }>();
  const add = (id: string, on: FeatureOn, facet: string, row: FeatureRow): void => {
    const group = groups.get(id);
    if (group === undefined) {
      groups.set(id, { on, facet, rows: [row] });
      return;
    }
    if (group.on !== on || group.facet !== facet) {
      throw new Error(`feature table "${id}" mixes ${group.on}/${group.facet} rows with ${on}/${facet} rows`);
    }
    group.rows.push(row);
  };
  for (const node of doc.nodes) add(tableIdOf(node.kind, registry), "node", node.facet, node);
  for (const edge of doc.edges) add(tableIdOf(edge.kind, registry), "edge", edge.facet, edge);
  for (const finding of doc.findings) add(FINDING_TABLE, "finding", FINDING_TABLE, finding);

  return [...groups.keys()].sort(compareStrings).map((id): FeatureTable => {
    const group = groups.get(id)!;
    const text = tableText(group.rows);
    return {
      id,
      facet: group.facet,
      on: group.on,
      rows: group.rows,
      hash: sha256(text),
      columns: columnsOf(group.rows),
    };
  });
}

/**
 * The document made of the selected tables (all of them when `ids` is omitted). Tables join in sorted id
 * order, and each row goes to nodes, edges or findings by its table's `on`.
 */
export function tablesToDoc(tables: readonly FeatureTable[], ids?: readonly string[]): IRDocument {
  const wanted = ids === undefined ? undefined : new Set(ids);
  const chosen = tables
    .filter((table) => wanted === undefined || wanted.has(table.id))
    .sort((a, b) => compareStrings(a.id, b.id));
  const doc: IRDocument = { nodes: [], edges: [], findings: [] };
  for (const table of chosen) {
    for (const row of table.rows) {
      if (table.on === "node") doc.nodes.push(row as IRNode);
      else if (table.on === "edge") doc.edges.push(row as IREdge);
      else doc.findings.push(row as IRFinding);
    }
  }
  return doc;
}
