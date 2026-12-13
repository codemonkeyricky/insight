import type * as WebTreeSitter from "web-tree-sitter";
import { getRuntime, loadLanguage, sharedParser, type SyntaxNode } from "./parser.js";
import type { Def, FileFacts, LoadedPack, Pos, Ref, Span } from "./types.js";

/** A pack after loadPack: its grammar and its compiled queries. */
export class Pack implements LoadedPack {
  id: string;
  language: WebTreeSitter.Language;
  queries: WebTreeSitter.Query[];

  constructor(id: string, language: WebTreeSitter.Language, queries: WebTreeSitter.Query[]) {
    this.id = id;
    this.language = language;
    this.queries = queries;
  }
}

/** Loads the grammar at wasmPath and compiles each query source against it. */
export async function loadPack(o: { id: string; wasmPath: string; queries: string[] }): Promise<LoadedPack> {
  const TS = await getRuntime();
  const language = await loadLanguage(o.wasmPath);
  const queries = o.queries.map((src) => compileQuery(TS, language, src));
  return new Pack(o.id, language, queries);
}

function compileQuery(TS: typeof WebTreeSitter, language: WebTreeSitter.Language, src: string): WebTreeSitter.Query {
  // Use the Query constructor; fall back to Language.query when this runtime build does not export it.
  const Ctor = (TS as { Query?: typeof WebTreeSitter.Query }).Query;
  if (typeof Ctor === "function") return new Ctor(language, src);
  return (language as unknown as { query(source: string): WebTreeSitter.Query }).query(src);
}

/** A def collected from one match, before containment and qnames are computed. */
interface RawDef {
  kind: "type" | "function";
  name: string;
  node: SyntaxNode;
  nameNode: SyntaxNode;
}

/** A ref anchor collected from one match. */
interface RawRef {
  name: string;
  node: SyntaxNode;
  text: string;
  parts: Record<string, string>;
}

/** Parses text with the pack's grammar and returns its defs and refs. Spans are 0-based. */
export function extractFacts(pack: LoadedPack, file: string, text: string): FileFacts {
  if (!(pack instanceof Pack)) throw new Error("extractFacts: pack was not created by loadPack");
  const parser = sharedParser();
  parser.setLanguage(pack.language);
  const tree = parser.parse(text);
  if (!tree) throw new Error(`extractFacts: parse failed for ${file}`);
  try {
    const rawDefs: RawDef[] = [];
    const rawRefs: RawRef[] = [];
    for (const query of pack.queries) {
      for (const match of query.matches(tree.rootNode)) {
        let kind: "type" | "function" | undefined;
        let defNode: SyntaxNode | undefined;
        let nameNode: SyntaxNode | undefined;
        const anchors: { name: string; node: SyntaxNode }[] = [];
        const parts: Record<string, string> = {};
        for (const capture of match.captures) {
          const seg = capture.name.split(".");
          if (seg[0] === "def") {
            if (seg.length === 2 && (seg[1] === "type" || seg[1] === "function")) {
              kind = seg[1];
              defNode = capture.node;
            } else if (seg.length === 3 && seg[2] === "name") {
              nameNode = capture.node;
            }
          } else if (seg[0] === "ref") {
            if (seg.length === 2) anchors.push({ name: capture.name, node: capture.node });
            else if (seg.length === 3 && seg[2] !== undefined) parts[seg[2]] = capture.node.text;
          }
        }
        if (kind !== undefined && defNode !== undefined) {
          rawDefs.push({ kind, name: nameNode?.text ?? "", node: defNode, nameNode: nameNode ?? defNode });
        }
        for (const a of anchors) {
          rawRefs.push({ name: a.name, node: a.node, text: a.node.text, parts: { ...parts } });
        }
      }
    }

    // Outer defs come first: sort by start ascending, then end descending.
    const defs = [...rawDefs].sort((a, b) => a.node.startIndex - b.node.startIndex || b.node.endIndex - a.node.endIndex);

    // A def's parent is the innermost other def that contains it, with a different range.
    // Sorted order puts enclosing defs before the defs they contain, so the nearest earlier match wins.
    const parentIdx: (number | undefined)[] = defs.map((d, i) => {
      for (let j = i - 1; j >= 0; j--) {
        const o = defs[j];
        if (o && contains(o.node, d.node) && !(o.node.startIndex === d.node.startIndex && o.node.endIndex === d.node.endIndex)) {
          return j;
        }
      }
      return undefined;
    });

    // qname: parent qname + "." + name. A repeated qname in the file gets "@<row+1>" (first keeps plain name).
    const qnames: string[] = [];
    const seen = new Set<string>();
    defs.forEach((d, i) => {
      const pIdx = parentIdx[i];
      const parentQname = pIdx === undefined ? undefined : qnames[pIdx];
      let qname = parentQname === undefined ? d.name : `${parentQname}.${d.name}`;
      if (seen.has(qname)) qname = `${qname}@${d.node.startPosition.row + 1}`;
      seen.add(qname);
      qnames.push(qname);
    });

    const outDefs: Def[] = defs.map((d, i) => {
      const pIdx = parentIdx[i];
      return {
        kind: d.kind,
        name: d.name,
        qname: qnames[i] ?? d.name,
        parent: pIdx === undefined ? undefined : qnames[pIdx],
        span: spanOf(file, d.node),
        nameSpan: spanOf(file, d.nameNode),
      };
    });

    // A ref's owner is the innermost def containing its anchor; equal ranges are allowed.
    const ownerOf = (node: SyntaxNode): string | undefined => {
      for (let j = defs.length - 1; j >= 0; j--) {
        const d = defs[j];
        if (d && contains(d.node, node)) return qnames[j];
      }
      return undefined;
    };

    const sortedRefs = [...rawRefs].sort((a, b) => a.node.startIndex - b.node.startIndex || cmp(a.name, b.name));
    const orderCount = new Map<string, number>();
    const outRefs: Ref[] = sortedRefs.map((r) => {
      const parentId = r.node.parent?.id ?? -1;
      const key = `${r.name}\u0000${parentId}`;
      const order = orderCount.get(key) ?? 0;
      orderCount.set(key, order + 1);
      return {
        name: r.name,
        owner: ownerOf(r.node),
        text: r.text,
        span: spanOf(file, r.node),
        parts: r.parts,
        order,
      };
    });

    return { file, defs: outDefs, refs: outRefs };
  } finally {
    tree.delete();
  }
}

/** True when outer's range contains inner's range (equal ranges count as contained). */
function contains(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex;
}

function spanOf(file: string, n: SyntaxNode): Span {
  const start: Pos = [n.startPosition.row, n.startPosition.column];
  const end: Pos = [n.endPosition.row, n.endPosition.column];
  return { file, start, end };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
