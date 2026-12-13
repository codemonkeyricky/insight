// Browser-safe: builds feature tables from an IR document in memory. Node-only file I/O lives in filestore.ts.
import type { IRDocument, IREdge, IRFinding, IRNode, KindRegistry } from "@insight/ir";
import { canonicalJson, compareStrings, sha256 } from "../util.js";

export type FeatureRow = IRNode | IREdge | IRFinding;
export type FeatureOn = "node" | "edge" | "finding";

/** Table id for findings. Findings carry no kind or facet, so they always go here. */
export const FINDING_TABLE = "finding";

export interface FeatureTable {
  /**
   * The last ancestor of the row's kind (its root), or the kind itself; FINDING_TABLE for findings. A root whose
   * rows disagree on facet or node/edge role is split: its id is `<root>~<on>~<facet>`. See buildTables.
   */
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

/** Separates the root kind from `on` and the facet in a split table id. Kind names never contain it. */
const SPLIT_SEPARATOR = "~";

/**
 * The root kind a table id names. A split id (`<root>~<on>~<facet>`) gives its root; any other id is returned
 * as it is. Use it to compare a table with a kind (needs and uses name root kinds).
 */
export function rootOfTableId(id: string): string {
  const at = id.indexOf(SPLIT_SEPARATOR);
  return at === -1 ? id : id.slice(0, at);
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

/**
 * Partitions a document into tables, sorted by id. Rows keep their document order inside each table.
 *
 * Rows are grouped by (root kind, on, facet). A root with one group keeps the root kind as its id, so a valid
 * document gets the same ids and hashes as before. A root whose rows disagree on facet or on node/edge role
 * (a plugin emitting a wrong facet, or one unregistered kind used as both node and edge) gets one table per
 * group, with id `<root>~<on>~<facet>`. Nothing is dropped and this never throws: validateIR reports the mix.
 */
export function buildTables(doc: IRDocument, registry: KindRegistry): FeatureTable[] {
  const groups = new Map<string, { root: string; on: FeatureOn; facet: string; rows: FeatureRow[] }>();
  const add = (root: string, on: FeatureOn, facet: string, row: FeatureRow): void => {
    const key = JSON.stringify([root, on, facet]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { root, on, facet, rows: [row] });
    else group.rows.push(row);
  };
  for (const node of doc.nodes) add(tableIdOf(node.kind, registry), "node", node.facet, node);
  for (const edge of doc.edges) add(tableIdOf(edge.kind, registry), "edge", edge.facet, edge);
  for (const finding of doc.findings) add(FINDING_TABLE, "finding", FINDING_TABLE, finding);

  const groupsPerRoot = new Map<string, number>();
  for (const group of groups.values()) groupsPerRoot.set(group.root, (groupsPerRoot.get(group.root) ?? 0) + 1);

  const tables = [...groups.values()].map((group): FeatureTable => {
    const id =
      groupsPerRoot.get(group.root) === 1 ? group.root : `${group.root}${SPLIT_SEPARATOR}${group.on}${SPLIT_SEPARATOR}${group.facet}`;
    return {
      id,
      facet: group.facet,
      on: group.on,
      rows: group.rows,
      hash: sha256(tableText(group.rows)),
      columns: columnsOf(group.rows),
    };
  });
  return tables.sort((a, b) => compareStrings(a.id, b.id));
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
