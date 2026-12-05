// Which paths a source read keeps. Mirrors the hosted indexer: the same folders are left out (node_modules, .git, the
// indexer's own state folder, git worktrees), and symlinks, hardlinks and special files are never read. Binary files are
// listed with bytes null, so they count toward the caps but are not downloaded.

/** Folder names left out wherever they appear (packages/core/indexer: ALWAYS_IGNORED, and STATE_DIR). */
const IGNORED_FOLDERS: ReadonlySet<string> = new Set(["node_modules", ".git", ".insight"]);
/** Git worktrees inside the repository duplicate it (packages/core/indexer: scanProject). */
const WORKTREES = ".claude/worktrees";

/**
 * Extensions of files that are binary, not source. A source language or config extension is never listed here.
 * Lowercase, without the dot.
 */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  // images
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "icns", "webp", "avif", "heic", "heif", "tif", "tiff", "psd", "jxl", "jp2",
  // fonts
  "ttf", "otf", "woff", "woff2", "eot",
  // archives and packages
  "zip", "gz", "tgz", "bz2", "tbz2", "xz", "txz", "zst", "lz", "lzma", "7z", "rar", "tar", "jar", "war", "ear", "apk", "aar",
  "whl", "deb", "rpm", "dmg", "iso",
  // audio and video
  "mp3", "mp4", "m4a", "m4v", "mov", "avi", "mkv", "webm", "wav", "ogg", "oga", "ogv", "flac", "aac", "wma", "wmv", "flv",
  // office and print documents
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
  // compiled, linked and bytecode output
  "o", "obj", "a", "lib", "so", "dylib", "dll", "exe", "bin", "class", "pyc", "pyo", "wasm", "elf", "ko", "node", "beam",
  "dex", "pdb", "ilk", "gch", "pch",
  // databases, git packs and keys
  "sqlite", "sqlite3", "db", "pack", "idx", "keystore", "jks", "p12", "pfx",
]);

/** True when the file name's extension marks it as binary. */
export function isBinaryPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  return BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/** The reason a repository-relative path is unsafe, or undefined. Absolute paths, empty, "." or ".." segments are unsafe. */
export function unsafeReason(path: string): string | undefined {
  if (path === "" || path.startsWith("/") || path.includes("\0")) return "unsafe path";
  if (path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return "unsafe path";
  return undefined;
}

/** The reason a repository-relative path is left out, or undefined when it is kept. */
export function skipReason(rel: string): string | undefined {
  const unsafe = unsafeReason(rel);
  if (unsafe !== undefined) return unsafe;
  for (const seg of rel.split("/")) {
    if (IGNORED_FOLDERS.has(seg)) return `${seg} folder`;
  }
  if (rel === WORKTREES || rel.startsWith(`${WORKTREES}/`)) return "git worktree";
  return undefined;
}

/** Normalizes a tar entry name: drops one leading "./". */
export function normalizeTarPath(raw: string): string {
  return raw.startsWith("./") ? raw.slice(2) : raw;
}

/**
 * Removes the archive's single top folder (GitHub writes "<owner>-<repo>-<sha>/" first). Undefined for an entry that is
 * not inside a top folder.
 */
export function stripTopFolder(path: string): string | undefined {
  const slash = path.indexOf("/");
  if (slash < 0) return undefined;
  return path.slice(slash + 1);
}
