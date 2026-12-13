import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractFacts, loadPack, type LoadedPack } from "@insight/query";
import type { ExtractContext, Frontend, IRBatch, ProjectRoot } from "@insight/sdk";
import { emitFile } from "./emit.js";
import { buildProject } from "./project.js";

const require = createRequire(import.meta.url);

const PY_RE = /\.py$/;
const SKIP_DIRS = new Set(["node_modules", ".git", ".insight", "dist", "build", ".venv", "venv", "__pycache__", "site-packages"]);

/** True when any path segment is a directory the pack never reads. */
const isSkipped = (rel: string): boolean => rel.split("/").some((seg) => SKIP_DIRS.has(seg));

/** The first Python file under the root, searched to depth 6 like SystemVerilog's findSource. */
function findSource(dir: string, depth: number, prefix = ""): string | undefined {
  if (depth < 0 || !existsSync(dir)) return undefined;
  const entries = readdirSync(dir, { withFileTypes: true });
  const file = entries.find((e) => e.isFile() && PY_RE.test(e.name));
  if (file) return `${prefix}${file.name}`;
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
    const hit = findSource(join(dir, entry.name), depth - 1, `${prefix}${entry.name}/`);
    if (hit) return hit;
  }
  return undefined;
}

let pack: Promise<LoadedPack> | undefined;
function getPack(): Promise<LoadedPack> {
  pack ??= loadPack({
    id: "frontend-python",
    wasmPath: require.resolve("tree-sitter-python/tree-sitter-python.wasm"),
    queries: ["structure", "imports", "calls"].map((n) =>
      readFileSync(fileURLToPath(new URL(`../data/queries/${n}.scm`, import.meta.url)), "utf8"),
    ),
  });
  return pack;
}

export const frontend: Frontend = {
  id: "frontend-python",
  version: "0.1.0",
  provides: ["calls", "packaging", "structure"],

  async detect(root: ProjectRoot) {
    const hit = findSource(root.path, 6);
    return hit ? { reason: `found ${hit}` } : null;
  },

  async *extract(ctx: ExtractContext): AsyncIterable<IRBatch> {
    const loaded = await getPack();
    const pyFiles = ctx.listFiles().filter((f) => PY_RE.test(f) && !isSkipped(f));
    const facts = [];
    for (const file of pyFiles) {
      facts.push(extractFacts(loaded, file, await ctx.readFile(file)));
    }
    const project = buildProject(facts, pyFiles);
    for (const file of ctx.files) yield emitFile(project, file);
  },
};

export default frontend;
