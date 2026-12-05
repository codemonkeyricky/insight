/** node:util: parseArgs is used by the export CLI and throws when called, never at import. promisify is used by the git
 * helpers (which only run for a folder with a .git, never in the browser) and wraps a callback-style function. */

export function parseArgs(_config?: unknown): never {
  throw new Error("util.parseArgs is not available in the browser");
}

export function promisify<T = unknown>(fn: (...args: unknown[]) => unknown): (...args: unknown[]) => Promise<T> {
  return (...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      fn(...args, (err: unknown, value: T) => (err ? reject(err) : resolve(value)));
    });
}
