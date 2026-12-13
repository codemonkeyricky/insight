/**
 * web-tree-sitter for the browser. The C/C++, SystemVerilog and Python frontends load it through require and then load their
 * grammar by the path require.resolve returns. This registers a copy of the module whose init and Language.load read
 * the runtime and each grammar as bytes from a reader: a fetch relative to the worker module in a browser, or a reader
 * the caller injects (the Node parity run). Nothing is read until a frontend first parses a file of its language, so a
 * repository without C++ or SystemVerilog files never requests those wasm files.
 */
import * as TreeSitter from "web-tree-sitter";
import { registerModule } from "./module.js";

/** A reader returns the bytes of one wasm file by its file name. */
export type GrammarReader = (file: string) => Promise<ArrayBuffer>;

/** The wasm files, by name. Each is a separate file under the worker folder (dist/worker/). */
export const GRAMMAR_FILES = {
  runtime: "web-tree-sitter.wasm",
  cpp: "tree-sitter-cpp.wasm",
  systemverilog: "tree-sitter-systemverilog.wasm",
  python: "tree-sitter-python.wasm",
} as const;

let baseUrl: string | undefined;
let reader: GrammarReader | undefined;

/** The URL that the wasm files are relative to: the worker module's folder. Set once by the bundle entry. */
export function setGrammarBase(url: string): void {
  baseUrl = url;
}

/** Overrides how the wasm bytes are read (the Node parity run). undefined restores the fetch-based reader. */
export function setGrammarReader(next: GrammarReader | undefined): void {
  reader = next;
}

async function readWasm(file: string): Promise<ArrayBuffer> {
  if (reader !== undefined) return reader(file);
  if (baseUrl === undefined) throw new Error("tree-sitter: grammar base URL is not set (the bundle entry calls setGrammarBase)");
  const url = new URL(file, baseUrl);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`tree-sitter: ${file} failed to load (HTTP ${response.status})`);
  return response.arrayBuffer();
}

/**
 * The runtime init in flight or done. Every frontend calls Parser.init, so the runtime is read and initialised once; a
 * rejected init is cleared so that a later call can retry.
 */
let runtimeInit: Promise<void> | undefined;

/** Parser.init loads the runtime wasm (once, on first use) and passes its bytes to the emscripten module. */
class BrowserParser extends TreeSitter.Parser {
  static init(options?: Parameters<typeof TreeSitter.Parser.init>[0]): Promise<void> {
    const pending = (runtimeInit ??= (async () => {
      const wasmBinary = new Uint8Array(await readWasm(GRAMMAR_FILES.runtime));
      await TreeSitter.Parser.init({ ...options, wasmBinary });
    })());
    pending.catch(() => {
      if (runtimeInit === pending) runtimeInit = undefined;
    });
    return pending;
  }
}

/** Language.load takes the path require.resolve gave (its file name) and loads that grammar's bytes. */
const BrowserLanguage = {
  async load(input: string | Uint8Array): Promise<TreeSitter.Language> {
    if (input instanceof Uint8Array) return TreeSitter.Language.load(input);
    const file = input.split("/").pop() ?? input;
    return TreeSitter.Language.load(new Uint8Array(await readWasm(file)));
  },
};

/** The module the frontends receive from require("web-tree-sitter"). Everything but Parser and Language is unchanged. */
export const browserTreeSitter = { ...TreeSitter, Parser: BrowserParser, Language: BrowserLanguage };

registerModule("web-tree-sitter", browserTreeSitter);
registerModule("tree-sitter-cpp/tree-sitter-cpp.wasm", null, GRAMMAR_FILES.cpp);
registerModule("tree-sitter-systemverilog/tree-sitter-systemverilog.wasm", null, GRAMMAR_FILES.systemverilog);
registerModule("tree-sitter-python/tree-sitter-python.wasm", null, GRAMMAR_FILES.python);
