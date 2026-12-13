// Languages in the browser bundle: each language's fixture must produce the same export from the bundle (in a vm context) as
// exportProject does on Node, the same normalisation as parity.test.ts. Each case runs in a fresh vm context, because the
// tree-sitter frontends cache their parser for the process: a fresh context shows which wasm files one run requests.
// The grammar wasm files are read by the test's reader from dist/worker/, the folder the site serves. The test asserts the
// exact set requested per repository: C/C++ and SystemVerilog request their grammar (and the runtime) only when the
// repository has files of that language, and a TypeScript-only repository requests none of them.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, cpSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { exportProject } from "@insight/export";
import { afterAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "../../..");
const PKG = join(here, "..");
const BUNDLE = join(PKG, "dist/node/indexer.iife.js");
const WORKER_DIR = join(PKG, "dist/worker");
const RUNTIME = "web-tree-sitter.wasm";
const CPP = "tree-sitter-cpp.wasm";
const SV = "tree-sitter-systemverilog.wasm";
const PY = "tree-sitter-python.wasm";

interface Case {
  name: string;
  dir: string;
  /** The wasm files one run requests: exact, in any order. */
  grammars: string[];
}

const CASES: Case[] = [
  { name: "cpp: lock-order-fixture", dir: join(REPO, "samples/lock-order-fixture"), grammars: [RUNTIME, CPP] },
  { name: "cpp: benchmark", dir: join(REPO, "samples/benchmark"), grammars: [RUNTIME, CPP, PY] },
  { name: "python: python-pilot", dir: join(REPO, "samples/python-pilot"), grammars: [RUNTIME, PY] },
  { name: "systemverilog: basic", dir: join(REPO, "packages/frontend/systemverilog/test/fixtures/basic"), grammars: [RUNTIME, SV] },
  { name: "bazel: sample-bazel", dir: join(REPO, "packages/frontend/bazel/test/fixtures/sample-bazel"), grammars: [RUNTIME, CPP] },
  { name: "cmake: cmake-sample", dir: join(REPO, "packages/core/indexer/test/fixtures/cmake-sample"), grammars: [RUNTIME, CPP] },
  { name: "jsonschema: generic", dir: join(REPO, "packages/frontend/jsonschema/test/fixtures/generic"), grammars: [] },
];
const TS_ONLY = { name: "typescript-only", dir: join(PKG, "test/fixtures/ts-project") };

type IndexFilesFn = (opts: {
  files: { path: string; size: number; bytes: Uint8Array | null }[];
  name: string;
  commit?: string;
  url?: string;
}) => Promise<{ files: Map<string, string>; meta: unknown }>;

interface Bundle {
  indexFiles: IndexFilesFn;
  ctx: Record<string, unknown>;
  requests: string[];
}

const scratch: string[] = [];

/** A fresh vm context with the bundle loaded and a reader that records each wasm file it is asked for. */
function freshBundle(): Bundle {
  if (!existsSync(BUNDLE)) throw new Error(`bundle missing at ${BUNDLE}: run "pnpm --filter @insight/browser-indexer build" first`);
  const requests: string[] = [];
  const ctx: Record<string, unknown> = {
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    URL,
    queueMicrotask,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(BUNDLE, "utf8"), ctx, { filename: "indexer.iife.js" });
  const setReader = ctx.__insightSetGrammarReader as (r: (file: string) => Promise<ArrayBuffer>) => void;
  setReader(async (file: string) => {
    requests.push(file);
    const bytes = readFileSync(join(WORKER_DIR, file));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  });
  return { indexFiles: ctx.__insightIndexFiles as IndexFilesFn, ctx, requests };
}

/** Every regular file under a folder, as relative paths with their bytes. */
function listFiles(root: string): { path: string; size: number; bytes: Uint8Array }[] {
  const out: { path: string; size: number; bytes: Uint8Array }[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const bytes = new Uint8Array(readFileSync(p));
        out.push({ path: relative(root, p).split("\\").join("/"), size: statSync(p).size, bytes });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

const TIME_KEY = /(capturedAt|finishedAt|addedAt|timestamp|updatedAt|createdAt|At|Ms|Duration|duration|elapsed|seconds)$/;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;

/** Normalises a parsed export: times and durations to a token, absolute roots to <root> (the same rules as parity.test.ts). */
function normalise(value: unknown, roots: string[]): unknown {
  if (Array.isArray(value)) return value.map((v) => normalise(v, roots));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "id" && typeof v === "string" && /^[0-9a-f]{8}$/.test(v)) out[k] = "<id>";
      else out[k] = TIME_KEY.test(k) && typeof v === "number" ? "<num>" : TIME_KEY.test(k) && typeof v === "string" ? "<time>" : normalise(v, roots);
    }
    return out;
  }
  if (typeof value === "string") {
    let s = value.replace(ISO, "<time>");
    for (const r of roots) s = s.split(r).join("<root>");
    return s;
  }
  return value;
}

/** The browser run's roots: the virtual project and state folders. */
const BROWSER_ROOTS = ["/project", "/work/home"];

function toBrowserFiles(ctx: Record<string, unknown>, files: { path: string; size: number; bytes: Uint8Array }[]) {
  const vmU8 = vm.runInContext("Uint8Array", ctx) as Uint8ArrayConstructor;
  return files.map((f) => ({ path: f.path, size: f.size, bytes: new vmU8(f.bytes) }));
}

/** Runs one fixture on Node and in the bundle and compares the exports. Returns the wasm files the bundle requested. */
async function compare(dir: string, name: string): Promise<{ requests: string[]; nodeFileCount: number }> {
  const work = mkdtempSync(join(tmpdir(), "bi-e-lang-"));
  scratch.push(work);
  const root = join(work, "project");
  const home = join(work, "home");
  cpSync(dir, root, { recursive: true });
  const files = listFiles(root);

  const node = await exportProject({ root, name, home });
  const bundle = freshBundle();
  const browser = await bundle.indexFiles({ files: toBrowserFiles(bundle.ctx, files), name });

  const nodeFiles = new Map(node.files);
  const browserFiles = new Map(browser.files as Map<string, string>);
  expect([...browserFiles.keys()].sort()).toEqual([...nodeFiles.keys()].sort());
  expect(nodeFiles.size).toBeGreaterThan(0);

  const roots = [root, home];
  for (const file of [...nodeFiles.keys()].sort()) {
    const a = normalise(JSON.parse(nodeFiles.get(file) as string), roots);
    const b = normalise(JSON.parse(browserFiles.get(file) as string), BROWSER_ROOTS);
    expect(b, file).toEqual(a);
  }
  expect(normalise({ ...(browser.meta as object) }, BROWSER_ROOTS)).toEqual(normalise({ ...node.meta }, roots));
  return { requests: [...bundle.requests].sort(), nodeFileCount: nodeFiles.size };
}

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe.each(CASES)("languages: $name", ({ name, dir, grammars }) => {
  it("matches exportProject on Node and requests exactly its grammar files", async () => {
    const { requests } = await compare(dir, name);
    expect(requests).toEqual([...grammars].sort());
  }, 600_000);
});

describe("grammar loading", () => {
  it("requests no grammar for a TypeScript-only repository", async () => {
    const { requests } = await compare(TS_ONLY.dir, TS_ONLY.name);
    expect(requests).toEqual([]);
  }, 600_000);

  it("reads each grammar as a separate file under dist/worker, and never inlines one into worker.js", () => {
    for (const file of [RUNTIME, CPP, SV, PY]) {
      expect(existsSync(join(WORKER_DIR, file)), file).toBe(true);
    }
    const worker = readFileSync(join(WORKER_DIR, "worker.js"));
    // The wasm magic number: a grammar inlined as bytes or as a base64 literal would show up here as raw bytes only,
    // so the module also must not name a grammar's bytes in a data URL.
    expect(worker.indexOf(Buffer.from([0x00, 0x61, 0x73, 0x6d]))).toBe(-1);
    expect(worker.toString("latin1")).not.toMatch(/data:application\/wasm/);
  });
});
