// Parity: the bundled indexFiles (the browser build) must produce the same export as exportProject on Node, for the same
// files. The bundle runs in a vm context that has no node modules and no node globals beyond the few the bundle needs
// (console, crypto, timers, TextEncoder, URL), so a missing shim fails the run rather than silently reaching the disk.
// Normalised: timestamps, durations, random project ids (8 hex), the absolute roots of the Node run and the virtual root of
// the browser run. The C++ sample is not used: the cpp frontend is not in the browser build yet.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, cpSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { exportProject } from "@insight/export";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const BUNDLE = join(here, "../dist/node/indexer.iife.js");
const CASES = [
  { name: "ts-fixture", dir: join(here, "fixtures/ts-project") },
  { name: "hosted-src", dir: join(here, "../../hosted/src") },
];

type IndexFilesFn = (opts: {
  files: { path: string; size: number; bytes: Uint8Array | null }[];
  name: string;
  commit?: string;
  url?: string;
}) => Promise<{ files: Map<string, string>; meta: unknown }>;

let ctx: Record<string, unknown>;
let browserIndexFiles: IndexFilesFn;
const scratch: string[] = [];

beforeAll(() => {
  if (!existsSync(BUNDLE)) throw new Error(`bundle missing at ${BUNDLE}: run "pnpm --filter @insight/browser-indexer build" first`);
  ctx = {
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
  browserIndexFiles = ctx.__insightIndexFiles as IndexFilesFn;
  expect(typeof browserIndexFiles).toBe("function");
});

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** Every regular file under a folder, as relative paths with their bytes (no .git expected in these fixtures). */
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

/** Normalises a parsed export: times and durations to a token, absolute roots to <root>. */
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

function toBrowserFiles(files: { path: string; size: number; bytes: Uint8Array }[]) {
  const vmU8 = vm.runInContext("Uint8Array", ctx) as Uint8ArrayConstructor;
  return files.map((f) => ({ path: f.path, size: f.size, bytes: new vmU8(f.bytes) }));
}

describe.each(CASES)("parity: $name", ({ dir }) => {
  it("produces the same files and JSON as exportProject on Node", async () => {
    const work = mkdtempSync(join(tmpdir(), "bi-d-parity-"));
    scratch.push(work);
    const root = join(work, "project");
    const home = join(work, "home");
    cpSync(dir, root, { recursive: true });
    const files = listFiles(root);

    const node = await exportProject({ root, name: "fixture", home });
    const browser = await browserIndexFiles({ files: toBrowserFiles(files), name: "fixture" });

    const nodeFiles = new Map(node.files);
    const browserFiles = new Map(browser.files as Map<string, string>);
    expect([...browserFiles.keys()].sort()).toEqual([...nodeFiles.keys()].sort());
    expect(nodeFiles.size).toBeGreaterThan(0);

    const roots = [root, home];
    for (const name of [...nodeFiles.keys()].sort()) {
      const a = normalise(JSON.parse(nodeFiles.get(name) as string), roots);
      const b = normalise(JSON.parse(browserFiles.get(name) as string), BROWSER_ROOTS);
      expect(b, name).toEqual(a);
    }
    expect(normalise({ ...browser.meta as object }, BROWSER_ROOTS)).toEqual(normalise({ ...node.meta }, roots));
  }, 600_000);
});

describe("bundle safety", () => {
  it("imports no node: specifier", () => {
    const text = readFileSync(BUNDLE, "utf8");
    expect(text).not.toMatch(/(?:from|import\(|require\()\s*["']node:/);
  });

  it("rejects a path that escapes the project folder", async () => {
    await expect(browserIndexFiles({ files: [{ path: "../escape.ts", size: 1, bytes: null }], name: "x" })).rejects.toThrow(/unsafe path/);
  });
});
