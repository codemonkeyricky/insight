/**
 * A synchronous, in-memory file system with the node:fs calls the indexer and its plugins use. Relative paths resolve
 * against the virtual "/". Errors carry Node's .code (ENOENT, EEXIST, EISDIR, ENOTDIR, ENOTEMPTY, EBADF).
 * readdirSync returns names sorted by code unit; Node returns them in the file system's own order.
 */

import { Buffer } from "./buffer.js";
import { basename, dirname, join, resolve } from "./path.js";
import { fileURLToPath } from "./url.js";

type PathLike = string | URL;

interface FileNode {
  kind: "file";
  data: Uint8Array;
  mtimeMs: number;
}
interface DirNode {
  kind: "dir";
  mtimeMs: number;
}
type Node = FileNode | DirNode;

export interface Stats {
  size: number;
  mtimeMs: number;
  mtime: Date;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface Dirent {
  name: string;
  parentPath: string;
  path: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

const nodes = new Map<string, Node>();
const kids = new Map<string, Set<string>>();
const fds = new Map<number, { path: string; cursor: number }>();
let nextFd = 3;

function link(path: string, node: Node): void {
  nodes.set(path, node);
  if (node.kind === "dir" && !kids.has(path)) kids.set(path, new Set());
  if (path !== "/") {
    const parent = dirname(path);
    let names = kids.get(parent);
    if (names === undefined) {
      names = new Set();
      kids.set(parent, names);
    }
    names.add(basename(path));
  }
}

function unlinkOne(path: string): void {
  nodes.delete(path);
  kids.delete(path);
  if (path !== "/") kids.get(dirname(path))?.delete(basename(path));
}

/** Removes a path and everything under it. */
function removeTree(path: string): void {
  for (const name of [...(kids.get(path) ?? [])]) removeTree(join(path, name));
  unlinkOne(path);
}

function fsError(code: string, errno: number, message: string, syscall: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${message}, ${syscall} '${path}'`), { code, errno, syscall, path });
}

function absPath(p: PathLike): string {
  return resolve(typeof p === "string" ? p : fileURLToPath(p));
}

function enoent(syscall: string, path: string): Error {
  return fsError("ENOENT", -2, "no such file or directory", syscall, path);
}

function nodeAt(path: string, syscall: string): Node {
  const node = nodes.get(path);
  if (node === undefined) throw enoent(syscall, path);
  return node;
}

/** Checks that the parent of a path exists and is a directory, as the OS does before creating an entry there. */
function requireParentDir(path: string, syscall: string): void {
  const parent = nodes.get(dirname(path));
  if (parent === undefined) throw enoent(syscall, path);
  if (parent.kind !== "dir") throw fsError("ENOTDIR", -20, "not a directory", syscall, path);
}

function statsOf(node: Node): Stats {
  return {
    size: node.kind === "file" ? node.data.byteLength : 0,
    mtimeMs: node.mtimeMs,
    mtime: new Date(node.mtimeMs),
    isFile: () => node.kind === "file",
    isDirectory: () => node.kind === "dir",
    isSymbolicLink: () => false,
  };
}

function direntOf(parentPath: string, name: string, node: Node): Dirent {
  return {
    name,
    parentPath,
    path: parentPath,
    isFile: () => node.kind === "file",
    isDirectory: () => node.kind === "dir",
    isSymbolicLink: () => false,
  };
}

function bytesOf(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
}

/** Empties the file system back to "/" and "/tmp", and closes every open descriptor. */
export function resetFileSystem(): void {
  nodes.clear();
  kids.clear();
  fds.clear();
  nextFd = 3;
  link("/", { kind: "dir", mtimeMs: Date.now() });
  mkdirSync("/tmp", { recursive: true });
}

/** Writes each file (a string is UTF-8), creating its folders. An existing file at the same path is replaced. */
export function mountFiles(files: Record<string, string | Uint8Array> | ReadonlyMap<string, string | Uint8Array>): void {
  const entries = files instanceof Map ? [...files.entries()] : Object.entries(files);
  for (const [p, data] of entries) {
    const path = absPath(p);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
}

export function existsSync(p: PathLike): boolean {
  try {
    return nodes.has(absPath(p));
  } catch {
    return false;
  }
}

export function statSync(p: PathLike, options?: { throwIfNoEntry?: boolean }): Stats | undefined {
  const path = absPath(p);
  if (options?.throwIfNoEntry === false && !nodes.has(path)) return undefined;
  return statsOf(nodeAt(path, "stat"));
}

export function lstatSync(p: PathLike, options?: { throwIfNoEntry?: boolean }): Stats | undefined {
  const path = absPath(p);
  if (options?.throwIfNoEntry === false && !nodes.has(path)) return undefined;
  return statsOf(nodeAt(path, "lstat"));
}

export function realpathSync(p: PathLike): string {
  const path = absPath(p);
  nodeAt(path, "lstat");
  return path;
}

/** Sets a path's mtime, as node:fs does: a number is seconds since the epoch, a Date or numeric string is also accepted. Access times are not tracked, so atime is ignored. */
export function utimesSync(p: PathLike, _atime: number | string | Date, mtime: number | string | Date): void {
  const path = absPath(p);
  const node = nodeAt(path, "utime");
  node.mtimeMs = mtime instanceof Date ? mtime.getTime() : Number(mtime) * 1000;
}

export function readdirSync(p: PathLike, options?: { withFileTypes?: false }): string[];
export function readdirSync(p: PathLike, options: { withFileTypes: true }): Dirent[];
export function readdirSync(p: PathLike, options?: { withFileTypes?: boolean }): string[] | Dirent[] {
  const path = absPath(p);
  const node = nodeAt(path, "scandir");
  if (node.kind !== "dir") throw fsError("ENOTDIR", -20, "not a directory", "scandir", path);
  const names = [...(kids.get(path) ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (options?.withFileTypes) {
    return names.map((name) => direntOf(path, name, nodes.get(join(path, name)) as Node));
  }
  return names;
}

export function mkdirSync(p: PathLike, options?: { recursive?: boolean }): string | undefined {
  const path = absPath(p);
  const existing = nodes.get(path);
  if (existing !== undefined) {
    if (options?.recursive && existing.kind === "dir") return undefined;
    throw fsError("EEXIST", -17, "file already exists", "mkdir", path);
  }
  if (options?.recursive) {
    let first: string | undefined;
    let current = "/";
    for (const seg of path.split("/").filter((s) => s.length > 0)) {
      current = join(current, seg);
      const node = nodes.get(current);
      if (node === undefined) {
        link(current, { kind: "dir", mtimeMs: Date.now() });
        first ??= current;
      } else if (node.kind !== "dir") {
        throw fsError("ENOTDIR", -20, "not a directory", "mkdir", path);
      }
    }
    return first;
  }
  requireParentDir(path, "mkdir");
  link(path, { kind: "dir", mtimeMs: Date.now() });
  return undefined;
}

export function mkdtempSync(prefix: string): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  for (let attempt = 0; attempt < 100; attempt++) {
    let suffix = "";
    for (let i = 0; i < 6; i++) suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
    const path = absPath(prefix + suffix);
    if (!nodes.has(path)) {
      mkdirSync(path);
      return path;
    }
  }
  throw fsError("EEXIST", -17, "file already exists", "mkdtemp", prefix);
}

export function writeFileSync(p: PathLike, data: string | Uint8Array, _options?: unknown): void {
  const path = absPath(p);
  const existing = nodes.get(path);
  if (existing?.kind === "dir") throw fsError("EISDIR", -21, "illegal operation on a directory", "open", path);
  requireParentDir(path, "open");
  link(path, { kind: "file", data: bytesOf(data), mtimeMs: Date.now() });
}

export function readFileSync(p: PathLike, options?: string | { encoding?: string | null }): Buffer | string {
  const path = absPath(p);
  const node = nodeAt(path, "open");
  if (node.kind === "dir") throw fsError("EISDIR", -21, "illegal operation on a directory", "read", path);
  const encoding = typeof options === "string" ? options : options?.encoding;
  if (encoding === undefined || encoding === null) return Buffer.from(node.data);
  if (encoding === "utf8" || encoding === "utf-8") return new TextDecoder("utf-8").decode(node.data);
  return Buffer.from(node.data).toString(encoding);
}

export function openSync(p: PathLike, flags: string = "r"): number {
  if (flags !== "r") throw new Error(`openSync: only read mode is supported in the browser file system, got "${flags}"`);
  const path = absPath(p);
  nodeAt(path, "open");
  const fd = nextFd++;
  fds.set(fd, { path, cursor: 0 });
  return fd;
}

export function readSync(
  fd: number,
  buffer: Uint8Array,
  offset?: number,
  length?: number,
  position?: number | null,
): number {
  const open = fds.get(fd);
  if (open === undefined) throw fsError("EBADF", -9, "bad file descriptor", "read", String(fd));
  const node = nodes.get(open.path);
  if (node === undefined || node.kind !== "file") throw fsError("EISDIR", -21, "illegal operation on a directory", "read", open.path);
  const start = position ?? open.cursor;
  const from = offset ?? 0;
  const want = Math.min(length ?? buffer.byteLength - from, buffer.byteLength - from);
  const n = Math.max(0, Math.min(want, node.data.byteLength - start));
  buffer.set(node.data.subarray(start, start + n), from);
  if (position === undefined || position === null) open.cursor += n;
  return n;
}

export function closeSync(fd: number): void {
  if (!fds.delete(fd)) throw fsError("EBADF", -9, "bad file descriptor", "close", String(fd));
}

export function renameSync(from: PathLike, to: PathLike): void {
  const src = absPath(from);
  const dst = absPath(to);
  const node = nodeAt(src, "rename");
  requireParentDir(dst, "rename");
  if (src === dst) return;
  const target = nodes.get(dst);
  if (target !== undefined) {
    if (target.kind === "dir" && node.kind === "file") throw fsError("EISDIR", -21, "illegal operation on a directory", "rename", dst);
    if (target.kind === "file" && node.kind === "dir") throw fsError("ENOTDIR", -20, "not a directory", "rename", dst);
    if (target.kind === "dir" && (kids.get(dst)?.size ?? 0) > 0) {
      throw fsError("ENOTEMPTY", -39, "directory not empty", "rename", dst);
    }
    removeTree(dst);
  }
  moveTree(src, dst);
}

/** Moves a path and everything under it to a new path whose parent already exists. */
function moveTree(src: string, dst: string): void {
  const entries: Array<[string, Node]> = [];
  const collect = (path: string): void => {
    entries.push([path, nodes.get(path) as Node]);
    for (const name of kids.get(path) ?? []) collect(join(path, name));
  };
  collect(src);
  removeTree(src);
  for (const [path, node] of entries) {
    const rel = path.slice(src.length);
    link(dst + rel, node);
  }
}

export function rmSync(p: PathLike, options?: { recursive?: boolean; force?: boolean }): void {
  const path = absPath(p);
  if (path === "/") throw fsError("EPERM", -1, "operation not permitted", "rm", path);
  const node = nodes.get(path);
  if (node === undefined) {
    if (options?.force) return;
    throw enoent("lstat", path);
  }
  if (node.kind === "dir" && !options?.recursive) {
    const err = new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`);
    throw Object.assign(err, { code: "ERR_FS_EISDIR", path });
  }
  removeTree(path);
}

