#!/usr/bin/env node
// Measures language-pack size: non-blank, non-comment lines per frontend.
// Reads files only. Takes no arguments. Prints a markdown table to stdout.
//
// Columns: frontend | ts (src/**/*.ts) | scm (data/queries/*.scm) | data json (data/**/*.json)
// Rows: one per packages/frontend/* directory (sorted by id), then `query`
// for packages/core/query (its src/**/*.ts).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", "dist"]);
const COMMENT_PREFIXES = ["//", "*", "/*", ";"];

// Recursively list files under dir whose path (relative to dir, POSIX-style)
// matches `test`. Directories named in SKIP_DIRS are not entered.
function walk(dir, test, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), test, out);
    } else if (entry.isFile()) {
      const full = join(dir, entry.name);
      if (test(full)) out.push(full);
    }
  }
  return out;
}

// Lines that are not blank and do not start with a comment marker.
function countCodeLines(file) {
  let n = 0;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (t === "") continue;
    if (COMMENT_PREFIXES.some((p) => t.startsWith(p))) continue;
    n++;
  }
  return n;
}

function countIn(files) {
  let total = 0;
  for (const f of files) total += countCodeLines(f);
  return total;
}

// Patterns are evaluated relative to the package root.
function measure(pkgRoot) {
  const rel = (f) => relative(pkgRoot, f).split(sep).join("/");
  const ts = walk(join(pkgRoot, "src"), (f) => f.endsWith(".ts") && rel(f).startsWith("src/"));
  const scm = walk(join(pkgRoot, "data", "queries"), (f) => f.endsWith(".scm") && !rel(f).slice("data/queries/".length).includes("/"));
  const json = walk(join(pkgRoot, "data"), (f) => f.endsWith(".json"));
  return { ts: countIn(ts), scm: countIn(scm), json: countIn(json) };
}

const frontendDir = join(ROOT, "packages", "frontend");
const frontends = readdirSync(frontendDir, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

const rows = frontends.map((id) => [id, measure(join(frontendDir, id))]);
rows.push(["query", measure(join(ROOT, "packages", "core", "query"))]);

const lines = ["| frontend | ts | scm | data json |", "| --- | ---: | ---: | ---: |"];
for (const [id, m] of rows) {
  lines.push(`| ${id} | ${m.ts} | ${m.scm} | ${m.json} |`);
}
process.stdout.write(lines.join("\n") + "\n");
