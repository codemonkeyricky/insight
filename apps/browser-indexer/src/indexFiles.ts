// Indexes a set of files that are already in memory, with the unchanged Node indexer (exportProject). The files are
// mounted into the in-memory shim file system, so the indexer reads them the way it reads a folder on disk.
import { setModuleImporter, type ModuleImporter } from "@insight/indexer";
import { exportProject, type ExportResult, type PhaseEvent } from "@insight/export";
import type { IndexLimits } from "@insight/indexer";
import ts from "typescript";
import { existsSync, mkdirSync, mountFiles, readFileSync, readdirSync, realpathSync, resetFileSystem, statSync, writeFileSync } from "./shims/fs.js";

/** One file of the project. `bytes` null means the file is listed but was not downloaded: it mounts as an empty file. */
export interface IndexFileInput {
  path: string;
  size: number;
  bytes: Uint8Array | null;
}

export interface IndexFilesOptions {
  files: IndexFileInput[];
  name: string;
  commit?: string;
  url?: string;
  limits?: IndexLimits;
  onPhase?: (p: PhaseEvent) => void;
}

/**
 * The preloaded data a bundle carries: the lens and frontend manifests, kinds files, schemas and effects data, and the
 * TypeScript lib files, keyed by their virtual absolute path (the repository layout under VIRTUAL_ROOT). The bundle
 * entry registers it once, before the first run.
 */
export interface BundleData {
  files: Record<string, string>;
  /** Plugin entry files keyed by their virtual absolute path, as the loader resolves them. */
  entries: ReadonlyMap<string, Record<string, unknown>>;
}

/** Where the repository layout lives in the shim file system. */
export const VIRTUAL_ROOT = "/insight";
/** Where the repository's files are mounted for a run. */
export const PROJECT_ROOT = "/project";
const HOME_ROOT = "/work/home";
/** Where the TypeScript lib files are mounted. ts.sys.getExecutingFilePath points into this folder. */
export const TS_LIB_DIR = `${VIRTUAL_ROOT}/node_modules/typescript/lib`;

let bundle: BundleData | undefined;

/** Registers the bundle's preloaded data. Called once by the bundle entry before any run. */
export function registerBundle(data: BundleData): void {
  bundle = data;
}

/**
 * A repository path as a safe relative path. Rejects absolute paths, empty, "." and ".." segments, backslashes and NUL,
 * so no file can be mounted outside the project folder.
 */
export function safeRelativePath(path: string): string {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    throw new Error(`unsafe path: ${JSON.stringify(path)}`);
  }
  const parts = path.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") throw new Error(`unsafe path: ${JSON.stringify(path)}`);
  }
  return parts.join("/");
}

/** The plugin importer: answers the loader from the bundle's entry table. Entries not bundled throw a clear reason. */
function bundledImporter(entries: ReadonlyMap<string, Record<string, unknown>>): ModuleImporter {
  return async (file: string) => {
    const mod = entries.get(file);
    if (mod === undefined) throw new Error(`plugin entry ${file} is not available in the browser yet`);
    return mod;
  };
}

interface TsSysHost {
  setSys?: (sys: unknown) => void;
  matchFiles?: (
    path: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean,
    currentDirectory: string,
    depth: number | undefined,
    getFileSystemEntries: (path: string) => { files: string[]; directories: string[] },
    realpath: (path: string) => string,
  ) => string[];
}

/** The file and directory names of a folder, sorted, as TypeScript's Node system lists them. */
function fileSystemEntries(path: string): { files: string[]; directories: string[] } {
  const files: string[] = [];
  const directories: string[] = [];
  for (const d of readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (d.isDirectory()) directories.push(d.name);
    else if (d.isFile()) files.push(d.name);
  }
  return { files, directories };
}

/** Gives the TypeScript module a ts.System backed by the shim file system. Must run before any frontend uses ts.sys. */
function installTypeScriptSys(): void {
  const host = ts as unknown as TsSysHost;
  if (typeof host.setSys !== "function") throw new Error("typescript: setSys is not available");
  const statOf = (p: string) => (existsSync(p) ? statSync(p) : undefined);
  const sys = {
    args: [] as string[],
    newLine: "\n",
    useCaseSensitiveFileNames: true,
    write: () => undefined,
    writeOutputIsTTY: () => false,
    readFile: (p: string) => {
      const s = statOf(p);
      if (s === undefined || !s.isFile()) return undefined;
      return readFileSync(p, "utf8") as string;
    },
    writeFile: (p: string, data: string) => {
      writeFileSync(p, data);
    },
    fileExists: (p: string) => statOf(p)?.isFile() ?? false,
    directoryExists: (p: string) => statOf(p)?.isDirectory() ?? false,
    createDirectory: (p: string) => {
      mkdirSync(p, { recursive: true });
    },
    readDirectory: (
      p: string,
      extensions?: readonly string[],
      excludes?: readonly string[],
      includes?: readonly string[],
      depth?: number,
    ): string[] => {
      if (typeof host.matchFiles !== "function") throw new Error("typescript: matchFiles is not available");
      return host.matchFiles(p, extensions, excludes, includes, true, PROJECT_ROOT, depth, fileSystemEntries, (x: string) => x);
    },
    getDirectories: (p: string) =>
      readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name),
    getCurrentDirectory: () => PROJECT_ROOT,
    getExecutingFilePath: () => `${TS_LIB_DIR}/typescript.js`,
    getEnvironmentVariable: () => "",
    realpath: (p: string) => realpathSync(p),
    resolvePath: (p: string) => p,
    getModifiedTime: (p: string) => statOf(p)?.mtime,
    exit: (code?: number): never => {
      throw new Error(`typescript exit(${code ?? 0}) is not available in the browser`);
    },
  };
  host.setSys(sys);
}

// Runs are serialized: the shim file system and the TypeScript host are process-wide, so two runs must not overlap.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Indexes the files and returns the export's files, exactly as exportProject does on Node. Safe to call again after a
 * run finishes. Throws ExportError (from exportProject) for a failed run, and a plain Error for an unsafe path.
 */
export function indexFiles(opts: IndexFilesOptions): Promise<ExportResult> {
  const run = queue.then(() => runOnce(opts));
  queue = run.catch(() => undefined);
  return run;
}

async function runOnce(opts: IndexFilesOptions): Promise<ExportResult> {
  if (bundle === undefined) throw new Error("indexFiles: no bundle registered (the bundle entry must call registerBundle)");
  const mounted = new Map<string, string | Uint8Array>(Object.entries(bundle.files));
  const seen = new Set<string>();
  for (const file of opts.files) {
    const rel = safeRelativePath(file.path);
    if (seen.has(rel)) throw new Error(`duplicate path: ${rel}`);
    seen.add(rel);
    mounted.set(`${PROJECT_ROOT}/${rel}`, file.bytes ?? "");
  }
  resetFileSystem();
  mountFiles(mounted);
  mkdirSync(HOME_ROOT, { recursive: true });
  installTypeScriptSys();
  const previous = setModuleImporter(bundledImporter(bundle.entries));
  try {
    return await exportProject({
      root: PROJECT_ROOT,
      name: opts.name,
      commit: opts.commit,
      url: opts.url,
      home: HOME_ROOT,
      limits: opts.limits,
      onPhase: opts.onPhase,
    });
  } finally {
    setModuleImporter(previous);
    resetFileSystem();
  }
}
