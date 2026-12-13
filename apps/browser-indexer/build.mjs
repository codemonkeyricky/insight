// Bundles the indexer for a browser Web Worker. Runs after tsc (package.json build), so the shims and the ALIASES table
// are read from dist/. Output:
//   dist/worker/worker.js     ES module worker entry (installIndexWorker, bundle registered)
//   dist/node/indexer.iife.js IIFE with globalThis.__insightIndexFiles = indexFiles, for the Node parity test in a vm
// Every module imported by the indexer is bundled. node: builtins and their bare names resolve to the shims in
// dist/shims (ALIASES). import.meta.url is rewritten per source file to the virtual URL that mirrors the repository,
// and the manifests, kinds files, schemas, effects data and TypeScript lib files are embedded and preloaded at that layout.
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, mkdirSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../..");
const DIST = join(here, "dist");
const VIRTUAL_ROOT = "/insight";
const STUBBED = new Set(["source-map-support", ...builtinModules.filter((m) => !m.startsWith("_"))]);
const SKIP_DIRS = new Set(["node_modules", "dist", "src", "test", "tests"]);
const ENTRY_WORKER = "insight:worker-entry";
const ENTRY_NODE = "insight:node-entry";

const { ALIASES } = await import(pathToFileURL(join(DIST, "shims/index.js")).href);
const shimPath = (name) => join(DIST, "shims", ALIASES[name].replace(/\.ts$/, ".js"));

/** The virtual absolute URL path of a real module file. */
function virtualOf(file) {
  const norm = file.split("\\").join("/");
  const nm = norm.lastIndexOf("/node_modules/");
  if (nm >= 0) return `${VIRTUAL_ROOT}/node_modules/${norm.slice(nm + "/node_modules/".length)}`;
  const rel = relative(REPO, file).split("\\").join("/");
  if (!rel.startsWith("..")) return `${VIRTUAL_ROOT}/${rel}`;
  return `${VIRTUAL_ROOT}/external/${posix.basename(norm)}`;
}

// ---- Preloaded data: manifests, kinds, schemas, effects data, TypeScript lib files, keyed by virtual path ----
const files = {};
const entries = []; // { key, file }
function mountText(absFile) {
  files[virtualOf(absFile)] = readFileSync(absFile, "utf8");
}
function mountJsonTree(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) mountJsonTree(p);
    else if (e.name.endsWith(".json") || e.name.endsWith(".scm")) mountText(p);
  }
}
function walk(dir, depth) {
  if (!existsSync(dir)) return;
  const hasPkg = existsSync(join(dir, "package.json"));
  const manifestPath = join(dir, "insight-plugin.json");
  if (hasPkg) mountText(join(dir, "package.json"));
  if (existsSync(manifestPath)) {
    mountText(manifestPath);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof manifest.kinds === "string") mountText(join(dir, manifest.kinds));
    // A role is a path (frontend, lens), an object with an entry path (resolver: scheme, entry, priority), or an array of those
    // (cpp resolver: one object per scheme). Flatten them; the loader imports each entry file once, even when several roles share it.
    for (const role of Object.values(manifest.roles ?? {}).flat()) {
      const rel = typeof role === "string" ? role : typeof role?.entry === "string" ? role.entry : undefined;
      if (rel === undefined) continue;
      const file = resolve(dir, rel);
      if (!existsSync(file)) throw new Error(`plugin ${manifest.id}: entry ${rel} is missing; build it first`);
      const key = virtualOf(file);
      if (!entries.some((e) => e.key === key)) entries.push({ key, file });
    }
  }
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = join(dir, e.name);
    if (e.name === "data" || e.name === "schema") mountJsonTree(p);
    else if (depth > 0 && !SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p, depth - 1);
  }
}
for (const top of ["packages", "plugins"]) walk(join(REPO, top), 4);
files[`${VIRTUAL_ROOT}/pnpm-workspace.yaml`] = readFileSync(join(REPO, "pnpm-workspace.yaml"), "utf8");

const require = createRequire(import.meta.url);
const tsLib = dirname(require.resolve("typescript"));
for (const name of readdirSync(tsLib)) {
  if (/^lib\..*\.d\.ts$/.test(name)) files[`${VIRTUAL_ROOT}/node_modules/typescript/lib/${name}`] = readFileSync(join(tsLib, name), "utf8");
}

// ---- Bundle-side source modules: the worker entry and the Node-testable entry ----
const sourceFile = (name) => join(DIST, name);
const entryImports = entries.map((e, i) => `import * as e${i} from ${JSON.stringify(e.file)};`).join("\n");
const entryMap = `new Map([${entries.map((e, i) => `[${JSON.stringify(e.key)}, e${i}]`).join(",")}])`;
const DATA_ID = "insight:data";
const dataFileModule = `import { mountFiles, resetFileSystem } from ${JSON.stringify(shimPath("fs"))};
const DATA_FILES = ${JSON.stringify(files)};
// Mounted when this module evaluates, which is before any plugin module: a module-level read of a data file must find it.
resetFileSystem();
mountFiles(DATA_FILES);
export { DATA_FILES };
`;
const entryTable = `${entryImports}\nconst ENTRY_TABLE = ${entryMap};\n`;
// The grammar wasm files sit next to worker.js. import.meta.url in this module is kept as written (the plugin rewrites only
// source modules), so the base is the URL of dist/worker/worker.js wherever the site hosts the folder.
// The tree-sitter shim is imported before the plugin entries: the frontends call require("web-tree-sitter") when their
// module evaluates, so the registration must run first (ES modules evaluate their imports in order).
const workerEntry = `import ${JSON.stringify(DATA_ID)};
import ${JSON.stringify(sourceFile("shims/tree-sitter.js"))};
${entryTable}import { registerBundle } from ${JSON.stringify(sourceFile("indexFiles.js"))};
import { installIndexWorker } from ${JSON.stringify(sourceFile("worker.js"))};
import { setGrammarBase } from ${JSON.stringify(sourceFile("shims/tree-sitter.js"))};
import { DATA_FILES } from ${JSON.stringify(DATA_ID)};
registerBundle({ files: DATA_FILES, entries: ENTRY_TABLE });
setGrammarBase(new URL("./", import.meta.url).href);
export { installIndexWorker };
`;
const nodeEntry = `import ${JSON.stringify(DATA_ID)};
import ${JSON.stringify(sourceFile("shims/tree-sitter.js"))};
${entryTable}import { registerBundle, indexFiles } from ${JSON.stringify(sourceFile("indexFiles.js"))};
import { setGrammarReader } from ${JSON.stringify(sourceFile("shims/tree-sitter.js"))};
import { DATA_FILES } from ${JSON.stringify(DATA_ID)};
registerBundle({ files: DATA_FILES, entries: ENTRY_TABLE });
globalThis.__insightIndexFiles = indexFiles;
globalThis.__insightSetGrammarReader = setGrammarReader;
`;

/** The wasm files the tree-sitter frontends load: the runtime and one grammar each, copied as separate files. */
function copyGrammarFiles(outDir) {
  const req = createRequire(import.meta.url);
  const wasm = [
    ["web-tree-sitter/web-tree-sitter.wasm", "web-tree-sitter.wasm"],
    ["tree-sitter-cpp/tree-sitter-cpp.wasm", "tree-sitter-cpp.wasm"],
    ["tree-sitter-systemverilog/tree-sitter-systemverilog.wasm", "tree-sitter-systemverilog.wasm"],
    ["tree-sitter-python/tree-sitter-python.wasm", "tree-sitter-python.wasm"],
  ];
  for (const [from, to] of wasm) copyFileSync(req.resolve(from), join(outDir, to));
}

const plugin = {
  name: "insight-browser",
  resolveId(source) {
    if (source === ENTRY_WORKER || source === ENTRY_NODE || source === DATA_ID) return `\0${source}`;
    if (Object.prototype.hasOwnProperty.call(ALIASES, source)) return shimPath(source);
    if (source.startsWith("node:") || STUBBED.has(source)) return `\0node-stub:${source.replace(/^node:/, "")}`;
    return null;
  },
  load(id) {
    if (id === `\0${ENTRY_WORKER}`) return workerEntry;
    if (id === `\0${ENTRY_NODE}`) return nodeEntry;
    if (id === `\0${DATA_ID}`) return dataFileModule;
    if (id.startsWith("\0node-stub:")) return "export default {};";
    return null;
  },
  transform(code, id) {
    if (id.startsWith("\0") || !code.includes("import.meta.url")) return null;
    return { code: code.split("import.meta.url").join(JSON.stringify(`file://${virtualOf(id)}`)), map: null };
  },
};

const inject = { process: [shimPath("process"), "process"], Buffer: [shimPath("buffer"), "Buffer"] };

function sizeOf(dir) {
  const out = [];
  const walkSize = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walkSize(p);
      else out.push([relative(here, p), statSync(p).size]);
    }
  };
  if (existsSync(dir)) walkSize(dir);
  return out;
}

const workerBuild = await rolldown({ input: { worker: ENTRY_WORKER }, platform: "browser", plugins: [plugin], transform: { inject }, logLevel: "warn" });
await workerBuild.write({ dir: join(DIST, "worker"), format: "es", entryFileNames: "worker.js", chunkFileNames: "chunks/[name]-[hash].js", minify: true });
copyGrammarFiles(join(DIST, "worker"));
const nodeBuild = await rolldown({ input: { indexer: ENTRY_NODE }, platform: "browser", plugins: [plugin], transform: { inject }, logLevel: "warn" });
mkdirSync(join(DIST, "node"), { recursive: true });
await nodeBuild.write({ dir: join(DIST, "node"), format: "iife", entryFileNames: "indexer.iife.js", minify: true });

const report = [...sizeOf(join(DIST, "worker")), ...sizeOf(join(DIST, "node"))];
let total = 0;
for (const [name, size] of report) {
  total += size;
  console.log(`browser-indexer bundle: ${name} ${(size / 1024).toFixed(1)} kB`);
}
console.log(`browser-indexer bundle: total ${(total / 1024).toFixed(1)} kB; ${Object.keys(files).length} data files; ${entries.length} plugin entries`);
