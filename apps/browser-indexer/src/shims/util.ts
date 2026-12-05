/** node:util: only parseArgs is used (by the export CLI). It throws when called, never at import. */

export function parseArgs(_config?: unknown): never {
  throw new Error("util.parseArgs is not available in the browser");
}
