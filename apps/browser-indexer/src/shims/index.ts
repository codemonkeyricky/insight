/**
 * The shim table: every module specifier the indexer source imports, mapped to the shim file that replaces it.
 * The bundler reads ALIASES to rewrite imports. Names outside this table are not shimmed.
 */

export const ALIASES: Readonly<Record<string, string>> = {
  "fs": "fs.ts",
  "node:fs": "fs.ts",
  "fs/promises": "fs-promises.ts",
  "node:fs/promises": "fs-promises.ts",
  "path": "path.ts",
  "node:path": "path.ts",
  "url": "url.ts",
  "node:url": "url.ts",
  "os": "os.ts",
  "node:os": "os.ts",
  "crypto": "crypto.ts",
  "node:crypto": "crypto.ts",
  "module": "module.ts",
  "node:module": "module.ts",
  "process": "process.ts",
  "node:process": "process.ts",
  "buffer": "buffer.ts",
  "node:buffer": "buffer.ts",
  "child_process": "child_process.ts",
  "node:child_process": "child_process.ts",
  "events": "events.ts",
  "node:events": "events.ts",
  "worker_threads": "worker_threads.ts",
  "node:worker_threads": "worker_threads.ts",
  "zlib": "zlib.ts",
  "node:zlib": "zlib.ts",
  "util": "util.ts",
  "node:util": "util.ts",
  "better-sqlite3": "better-sqlite3.ts",
};

/** The shim file for a specifier, or undefined when the specifier is not shimmed. */
export function shimFor(specifier: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(ALIASES, specifier) ? ALIASES[specifier] : undefined;
}
