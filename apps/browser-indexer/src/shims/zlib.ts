/** node:zlib: no gzip in the browser shim. gzipSync throws when called, never at import. */

export function gzipSync(_data: unknown, _options?: unknown): never {
  throw new Error("zlib.gzipSync is not available in the browser");
}
