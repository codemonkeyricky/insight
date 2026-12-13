import { createRequire } from "node:module";
import type * as WebTreeSitter from "web-tree-sitter";

export type { Node as SyntaxNode, Tree } from "web-tree-sitter";

// web-tree-sitter is CommonJS with named exports. Loading it through createRequire avoids depending
// on how the bundler or Node interoperates with its module shape.
const require = createRequire(import.meta.url);
const TreeSitter = require("web-tree-sitter") as typeof WebTreeSitter;

let runtimeReady: Promise<typeof WebTreeSitter> | undefined;
let parser: WebTreeSitter.Parser | undefined;
const languages = new Map<string, Promise<WebTreeSitter.Language>>();

/** Runs Parser.init once per process and creates the one shared parser. */
export function getRuntime(): Promise<typeof WebTreeSitter> {
  runtimeReady ??= (async () => {
    await TreeSitter.Parser.init();
    parser ??= new TreeSitter.Parser();
    return TreeSitter;
  })();
  return runtimeReady;
}

/** One Language per WASM path. A failed load is evicted so a later call can retry. */
export function loadLanguage(path: string): Promise<WebTreeSitter.Language> {
  let language = languages.get(path);
  if (!language) {
    language = TreeSitter.Language.load(path);
    languages.set(path, language);
    language.catch(() => languages.delete(path));
  }
  return language;
}

/** The shared parser. Only valid after getRuntime() has resolved. */
export function sharedParser(): WebTreeSitter.Parser {
  if (!parser) throw new Error("query runtime is not initialised; call loadPack first");
  return parser;
}
