import type { Buffer } from "./buffer.js";
import { readFileSync } from "./fs.js";

/** node:fs/promises for the in-memory file system: readFile resolves with what readFileSync returns. */
export async function readFile(p: string | URL, options?: string | { encoding?: string | null }): Promise<Buffer | string> {
  return readFileSync(p, options);
}
