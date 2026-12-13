export type Pos = [row: number, col: number]; // 0-based tree-sitter positions
export interface Span { file: string; start: Pos; end: Pos }
export interface Def {
  kind: "type" | "function"; name: string;
  qname: string;   // "Outer.inner"; a repeated qname in one file gets suffix "@<row+1>"
  parent?: string; // qname of innermost enclosing Def; undefined at module level
  span: Span; nameSpan: Span;
}
export interface Ref {
  name: string;    // capture name, e.g. "ref.base"
  owner?: string;  // qname of innermost enclosing Def; undefined at module level
  text: string; span: Span;
  parts: Record<string, string>; // "@<name>.<part>" captures of the same match, by part
  order: number;   // index among refs of this name under the same tree-sitter parent node
}
export interface FileFacts { file: string; defs: Def[]; refs: Ref[] }
export interface LoadedPack { readonly id: string }
