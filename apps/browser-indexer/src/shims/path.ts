/**
 * posix path functions with Node's semantics (node:path on Linux and macOS). The working directory is the virtual "/",
 * since a browser has no process cwd.
 */

export const sep = "/";
export const delimiter = ":";

const CWD = "/";

function normalizeString(path: string, allowAboveRoot: boolean): string {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (allowAboveRoot) out.push("..");
    } else {
      out.push(seg);
    }
  }
  return out.join("/");
}

export function normalize(path: string): string {
  if (path.length === 0) return ".";
  const isAbs = path[0] === "/";
  const trailing = path[path.length - 1] === "/";
  let body = normalizeString(path, !isAbs);
  if (body.length === 0) {
    if (isAbs) return "/";
    return trailing ? "./" : ".";
  }
  if (trailing) body += "/";
  return isAbs ? `/${body}` : body;
}

export function join(...parts: string[]): string {
  const joined = parts.filter((p) => p.length > 0).join("/");
  if (joined.length === 0) return ".";
  return normalize(joined);
}

export function resolve(...parts: string[]): string {
  let resolved = "";
  let absolute = false;
  for (let i = parts.length - 1; i >= -1 && !absolute; i--) {
    const p = i >= 0 ? (parts[i] as string) : CWD;
    if (p.length === 0) continue;
    resolved = `${p}/${resolved}`;
    absolute = p[0] === "/";
  }
  resolved = normalizeString(resolved, !absolute);
  if (absolute) return `/${resolved}`;
  return resolved.length > 0 ? resolved : ".";
}

export function isAbsolute(path: string): boolean {
  return path.length > 0 && path[0] === "/";
}

/** Node's posix dirname, line for line. */
export function dirname(path: string): string {
  if (path.length === 0) return ".";
  const hasRoot = path[0] === "/";
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    if (path[i] === "/") {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? "/" : ".";
  if (hasRoot && end === 1) return "//";
  return path.slice(0, end);
}

export function basename(path: string, ext?: string): string {
  if (ext !== undefined && ext.length > 0 && ext === path) return "";
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  if (end === 0) return "";
  const start = path.lastIndexOf("/", end - 1) + 1;
  let base = path.slice(start, end);
  if (ext !== undefined && base !== ext && base.endsWith(ext)) base = base.slice(0, base.length - ext.length);
  return base;
}

export function extname(path: string): string {
  const base = basename(path);
  if (base === "..") return "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
}

export function relative(from: string, to: string): string {
  const a = resolve(from);
  const b = resolve(to);
  if (a === b) return "";
  const fromParts = a.split("/").filter((s) => s.length > 0);
  const toParts = b.split("/").filter((s) => s.length > 0);
  let i = 0;
  while (i < fromParts.length && i < toParts.length && fromParts[i] === toParts[i]) i++;
  const up = fromParts.slice(i).map(() => "..");
  return [...up, ...toParts.slice(i)].join("/");
}

export const posix = {
  sep,
  delimiter,
  normalize,
  join,
  resolve,
  isAbsolute,
  dirname,
  basename,
  extname,
  relative,
};

export default posix;
