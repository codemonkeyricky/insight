#!/usr/bin/env node
// Packages the hosted deployment in the Vercel Build Output API layout:
//
//   <outDir>/.vercel/output/config.json                version 3: files first, then the API rewrites, then /index.html (/indexer/* never falls back)
//   <outDir>/.vercel/output/static/                    the hosted web build (VITE_STORAGE_BASE = KV_PUBLIC_BASE/)
//   <outDir>/.vercel/output/static/indexer/            apps/browser-indexer/dist/worker (worker.js, chunks/, .wasm) plus boot.js,
//                                                      which the web app starts as new Worker("/indexer/boot.js", { type: "module" })
//   <outDir>/.vercel/output/functions/api/index.func   one Function: POST /api/index, GET /api/status, GET /api/coupling,
//                                                      GET /api/health, /api/auth/*, /api/private/* (self-contained Node bundle; the route comes from ?route=)
//
// The Function holds node_modules from `pnpm deploy --prod` (hoisted linker, so no symlinks), the hosted dist, the built-in
// plugins under packages/ (frontends and lenses; cmake is packages/frontend/cmake), and a pnpm-workspace.yaml marker at its root. Core finds built-in plugins by walking
// up from its own file to pnpm-workspace.yaml, so the marker makes that root the bundle, not the repository.
// better-sqlite3 is dropped: the hosted export never opens index.sqlite (writeIndexDb is false), and it is imported lazily.
//
//   KV_PUBLIC_BASE=https://insight-storage.<account>.workers.dev node scripts/build-vercel-hosted.mjs <outDir>
//   (KV_PUBLIC_BASE falls back to R2_PUBLIC_BASE)
//   then: cd <outDir> && vercel deploy --prebuilt --prod --archive=tgz
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FUNCTION_LIMIT_BYTES = 250 * 1024 * 1024;
/** One Function serves every API route (see apps/hosted/src/vercel.ts). */
const FUNCTIONS = [{ dir: "functions/api/index.func" }];
/** The API paths the rewrites send to the Function, each with its route name. */
const API_ROUTES = [
  { src: "/api/index", route: "index" },
  { src: "/api/status", route: "status" },
  { src: "/api/coupling", route: "coupling" },
  { src: "/api/health", route: "health" },
  { src: "/api/auth/login", route: "auth-login" },
  { src: "/api/auth/callback", route: "auth-callback" },
  { src: "/api/auth/logout", route: "auth-logout" },
  { src: "/api/auth/me", route: "auth-me" },
  { src: "/api/private/grant", route: "private-grant" },
  { src: "/api/private/source", route: "private-source" },
  { src: "/api/private/latest", route: "private-latest" },
  { src: "/api/private/repos", route: "private-repos" },
  { src: "/api/private/archive", route: "private-archive" },
];
/** The browser indexer bundle, copied to /indexer/ (boot.js is written beside it: it is not in dist/worker). */
const INDEXER_SRC = join(repo, "apps", "browser-indexer", "dist", "worker");
const INDEXER_BOOT = `import { installIndexWorker } from "./worker.js";\ninstallIndexWorker(self);\n`;
const JS_TYPE = "text/javascript; charset=utf-8";
/** worker.js, boot.js and the .wasm files keep their names across builds, so they revalidate rather than cache as immutable. */
const REVALIDATE = "public, max-age=0, must-revalidate";
/** The chunks are content-hashed by the bundler (name-HASH.js), so their names change whenever their bytes do. */
const IMMUTABLE = "public, max-age=31536000, immutable";

function fail(message) {
  console.error(`build-vercel-hosted: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repo, stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} failed with ${result.status ?? result.signal}`);
}

/** Total bytes and file count of a folder tree. Symlinks are counted as the files they point to. */
function treeSize(dir) {
  let bytes = 0;
  let files = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = treeSize(path);
      bytes += inner.bytes;
      files += inner.files;
    } else {
      bytes += statSync(path).size;
      files += 1;
    }
  }
  return { bytes, files };
}

/**
 * Tree-sitter grammar packages (tree-sitter-cpp, tree-sitter-systemverilog, ...) ship C sources, prebuilt native bindings and
 * build inputs. The runtime loads only their .wasm (require.resolve("<grammar>/<grammar>.wasm")), so these are removed.
 * web-tree-sitter is not matched: it needs its own wasm. Kept: package.json, *.wasm, queries/, LICENSE.
 */
const GRAMMAR_PACKAGE = /^tree-sitter-/;
const GRAMMAR_PRUNE = ["prebuilds", "src", "bindings", "binding.gyp", "grammar.js", "build"];

function sizeOf(path) {
  return statSync(path).isDirectory() ? treeSize(path).bytes : statSync(path).size;
}

/** Removes the source and native build parts of every tree-sitter-* grammar package under node_modules (nested ones included). */
function pruneGrammarPackages(modulesDir) {
  let removedBytes = 0;
  const walk = (folder) => {
    const pkgPath = join(folder, "package.json");
    if (existsSync(pkgPath)) {
      let name;
      try {
        name = JSON.parse(readFileSync(pkgPath, "utf8")).name;
      } catch {
        name = undefined;
      }
      if (typeof name === "string" && GRAMMAR_PACKAGE.test(name)) {
        for (const entry of GRAMMAR_PRUNE) {
          const target = join(folder, entry);
          if (!existsSync(target)) continue;
          const bytes = sizeOf(target);
          rmSync(target, { recursive: true, force: true });
          removedBytes += bytes;
          console.log(`pruned ${name}/${entry}: ${(bytes / (1024 * 1024)).toFixed(1)} MB`);
        }
      }
    }
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(folder, entry.name));
    }
  };
  walk(modulesDir);
  console.log(`grammar pruning saved ${(removedBytes / (1024 * 1024)).toFixed(1)} MB`);
  return removedBytes;
}

/** The workspace packages that carry an insight-plugin.json: the built-in plugins, found the way core finds them. */
function builtinPlugins() {
  const found = [];
  for (const base of ["packages"]) {
    const root = join(repo, base);
    if (!existsSync(root)) continue;
    // A group folder (no manifest, no package.json), such as packages/lens/, holds plugins one level down.
    for (const name of readdirSync(root).sort()) {
      const dir = join(root, name);
      if (!statSync(dir).isDirectory()) continue;
      if (existsSync(join(dir, "insight-plugin.json"))) {
        found.push({ base, name, dir });
      } else if (!existsSync(join(dir, "package.json"))) {
        for (const sub of readdirSync(dir).sort()) {
          const subDir = join(dir, sub);
          if (statSync(subDir).isDirectory() && existsSync(join(subDir, "insight-plugin.json"))) {
            found.push({ base, name: `${name}/${sub}`, dir: subDir });
          }
        }
      }
    }
  }
  return found;
}

const outArg = process.argv[2];
if (!outArg) fail("usage: node scripts/build-vercel-hosted.mjs <outDir>  (env: KV_PUBLIC_BASE, or R2_PUBLIC_BASE)");
const publicBase = (process.env.KV_PUBLIC_BASE || process.env.R2_PUBLIC_BASE || "").replace(/\/+$/, "");
if (!/^https:\/\/[^/\s]+/.test(publicBase)) fail("KV_PUBLIC_BASE must be the public https URL of the storage Worker, e.g. https://insight-storage.<account>.workers.dev");

const out = resolve(outArg);
const outputRoot = join(out, ".vercel", "output");
rmSync(join(out, ".vercel"), { recursive: true, force: true });
mkdirSync(outputRoot, { recursive: true });

// 1. The packages the function needs, built (the web build reads their types through tsc too).
run("pnpm", ["--filter", "@insight/hosted...", "build"]);

// 1b. The browser indexer's Web Worker bundle, built here so /indexer/ never ships a stale or missing dist/worker.
run("pnpm", ["--filter", "@insight/browser-indexer...", "build"]);
if (!existsSync(join(INDEXER_SRC, "worker.js"))) fail(`${join(INDEXER_SRC, "worker.js")} is missing after the @insight/browser-indexer build`);

// 2. The hosted web build, pointed at the bucket's public URL.
const staticDir = join(outputRoot, "static");
run("pnpm", ["--filter", "@insight/web", "exec", "tsc", "-p", "tsconfig.json", "--noEmit"]);
run("pnpm", ["--filter", "@insight/web", "exec", "vite", "build", "--outDir", staticDir, "--emptyOutDir"], {
  cwd: join(repo, "apps", "web"),
  env: { ...process.env, VITE_HOSTED: "1", VITE_STORAGE_BASE: `${publicBase}/` },
});

// 2b. The indexer under /indexer/: every file of dist/worker (worker.js, chunks/, any .wasm), then boot.js beside them.
const indexerDir = join(staticDir, "indexer");
cpSync(INDEXER_SRC, indexerDir, { recursive: true });
writeFileSync(join(indexerDir, "boot.js"), INDEXER_BOOT);
if (!existsSync(join(indexerDir, "worker.js")) || !existsSync(join(indexerDir, "boot.js"))) fail(`the indexer copy under ${indexerDir} is incomplete`);
console.log(`indexer: ${treeSize(indexerDir).files} files, ${(treeSize(indexerDir).bytes / (1024 * 1024)).toFixed(1)} MB under /indexer/`);

// 3. One pnpm deploy of @insight/hosted (production dependencies, hoisted, no symlinks), then copied into each function.
const deployDir = mkdtempSync(join(tmpdir(), "insight-hosted-deploy-"));
try {
  run("pnpm", ["--filter", "@insight/hosted", "deploy", "--prod", "--config.node-linker=hoisted", deployDir]);
  const modules = join(deployDir, "node_modules");
  rmSync(join(modules, ".bin"), { recursive: true, force: true });
  rmSync(join(modules, "better-sqlite3"), { recursive: true, force: true });

  const plugins = builtinPlugins();
  for (const fn of FUNCTIONS) {
    const dest = join(outputRoot, fn.dir);
    mkdirSync(dest, { recursive: true });
    cpSync(modules, join(dest, "node_modules"), { recursive: true, dereference: true });
    pruneGrammarPackages(join(dest, "node_modules"));
    cpSync(join(deployDir, "dist"), join(dest, "dist"), { recursive: true });
    cpSync(join(deployDir, "package.json"), join(dest, "package.json"));

    // Built-in plugins: packages/<dir> from the deployed copy (their dependencies resolve from node_modules above).
    for (const plugin of plugins) {
      const target = join(dest, plugin.base, plugin.name);
      mkdirSync(dirname(target), { recursive: true });
      const pkg = JSON.parse(readFileSync(join(plugin.dir, "package.json"), "utf8")).name;
      const source = join(modules, ...pkg.split("/"));
      if (!existsSync(source)) fail(`${pkg} is not in the deployed node_modules; add it to apps/hosted dependencies`);
      cpSync(source, target, { recursive: true, dereference: true });
    }
    writeFileSync(join(dest, "pnpm-workspace.yaml"), "# Marks this bundle as the root for built-in plugin discovery (packages/).\npackages: []\n");

    writeFileSync(
      join(dest, "handler.mjs"),
      `// Vercel Node entry: every API route (index, status, health). The default export takes (req, res).\nimport { nodeHandler } from "./dist/vercel-node.js";\nexport default nodeHandler();\n`,
    );
    writeFileSync(
      join(dest, ".vc-config.json"),
      `${JSON.stringify(
        {
          runtime: "nodejs22.x",
          handler: "handler.mjs",
          launcherType: "Nodejs",
          shouldAddHelpers: false,
          supportsResponseStreaming: true,
          maxDuration: 300,
          memory: 2048,
        },
        null,
        2,
      )}\n`,
    );
  }
} finally {
  rmSync(deployDir, { recursive: true, force: true });
}

// 3b. Runtime guard. Vercel's Node runtime cannot require() ESM, and a dependency that moves to an ESM-only release
// (light-my-request -> cookie@2 did) would still work on the build machine's newer Node. So the Function is loaded here
// with require(esm) disabled, the way the Vercel runtime loads it: the handler by import, fastify by require.
for (const fn of FUNCTIONS) {
  const dest = join(outputRoot, fn.dir);
  const checks = [
    ["handler import", ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(join(dest, "handler.mjs")).href)})`]],
    ["fastify require", ["-e", `require(${JSON.stringify(join(dest, "node_modules", "fastify"))})`]],
  ];
  for (const [label, args] of checks) {
    try {
      execFileSync(process.execPath, ["--no-experimental-require-module", ...args], { cwd: dest, stdio: "inherit" });
    } catch {
      fail(`runtime guard failed (${label}) for ${fn.dir}: the Function does not load under the Vercel Node runtime. Check for an ESM-only dependency (require(esm) is disabled there).`);
    }
  }
  console.log(`runtime guard ok: ${fn.dir} (handler import, fastify require with require(esm) disabled)`);
}

// 4. The routing: real files first, then the API rewrites (each sends its route name as ?route=, so the Function does not
// depend on the path it is reached by), then the app shell for client-side routes.
const apiRoutes = API_ROUTES.map(({ src, route }) => ({ src: `^${src}$`, dest: `/api/index?route=${route}` }));
// /indexer/ files are static: the header routes only set the type and cache of the file that the filesystem handle serves
// (their patterns do not overlap). A missing /indexer/ path answers 404 rather than the app shell.
const indexerHeaders = [
  { src: "^/indexer/chunks/.+\\.js$", headers: { "content-type": JS_TYPE, "cache-control": IMMUTABLE }, continue: true },
  { src: "^/indexer/[^/]+\\.js$", headers: { "content-type": JS_TYPE, "cache-control": REVALIDATE }, continue: true },
  { src: "^/indexer/.+\\.wasm$", headers: { "content-type": "application/wasm", "cache-control": REVALIDATE }, continue: true },
];
writeFileSync(
  join(outputRoot, "config.json"),
  `${JSON.stringify(
    {
      version: 3,
      routes: [
        ...indexerHeaders,
        { handle: "filesystem" },
        ...apiRoutes,
        { src: "^/indexer/.*$", status: 404 },
        { src: "/(.*)", dest: "/index.html" },
      ],
    },
    null,
    2,
  )}\n`,
);

// 5. Report: each function's unzipped size and file count, checked against the 250 MB limit.
let over = false;
for (const fn of FUNCTIONS) {
  const { bytes, files } = treeSize(join(outputRoot, fn.dir));
  const mb = (bytes / (1024 * 1024)).toFixed(1);
  console.log(`${fn.dir}: ${mb} MB unzipped, ${files} files`);
  if (bytes >= FUNCTION_LIMIT_BYTES) over = true;
}
if (over) fail("a function is over the 250 MB unzipped limit");
console.log(`packaged ${outputRoot}; deploy with: cd ${out} && vercel deploy --prebuilt --prod --archive=tgz`);
