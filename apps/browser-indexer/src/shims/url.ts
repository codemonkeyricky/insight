/** fileURLToPath and pathToFileURL for file: URLs, with Node's percent-decoding and encoding on posix. */

import { resolve } from "./path.js";

export function fileURLToPath(url: string | URL): string {
  const u = typeof url === "string" ? new URL(url) : url;
  if (u.protocol !== "file:") throw new TypeError(`The URL must be of scheme file, got ${u.protocol}`);
  if (u.hostname !== "" && u.hostname !== "localhost") throw new TypeError("File URL host must be localhost or empty");
  return decodeURIComponent(u.pathname);
}

export function pathToFileURL(path: string): URL {
  const abs = resolve(path);
  const url = new URL("file:///");
  url.pathname = abs.split("/").map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ":")).join("/");
  return url;
}
