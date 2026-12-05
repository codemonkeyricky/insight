/**
 * node:module for the browser: createRequire returns a require that reads from a registry the worker fills with
 * registerModule (for example, web-tree-sitter). An unregistered specifier throws a clear error.
 */

const exportsById = new Map<string, unknown>();
const pathById = new Map<string, string>();

export interface BrowserRequire {
  (id: string): unknown;
  resolve(id: string): string;
  cache: Record<string, unknown>;
}

/** Makes a module value available to require under a specifier. path is what require.resolve returns for it. */
export function registerModule(specifier: string, value: unknown, path: string = `/node_modules/${specifier}/index.js`): void {
  exportsById.set(specifier, value);
  pathById.set(specifier, path);
}

export function clearModules(): void {
  exportsById.clear();
  pathById.clear();
}

export function createRequire(_url: string | URL): BrowserRequire {
  const require = ((id: string): unknown => {
    if (!exportsById.has(id)) {
      throw new Error(`Cannot find module '${id}': it is not registered in the browser module registry (registerModule)`);
    }
    return exportsById.get(id);
  }) as BrowserRequire;
  require.resolve = (id: string): string => {
    const path = pathById.get(id);
    if (path === undefined) throw new Error(`Cannot resolve module '${id}': it is not registered in the browser module registry`);
    return path;
  };
  require.cache = {};
  return require;
}
