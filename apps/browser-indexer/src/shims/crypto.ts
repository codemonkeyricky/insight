/**
 * node:crypto for the browser: createHash supports sha256 only (synchronous, from @noble/hashes), and randomUUID uses
 * the Web Crypto API.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { Buffer } from "./buffer.js";

type HashInput = string | Uint8Array;

export class Hash {
  private readonly state = sha256.create();
  private done = false;

  update(data: HashInput): this {
    if (this.done) throw new Error("Digest already called");
    this.state.update(typeof data === "string" ? new TextEncoder().encode(data) : data);
    return this;
  }

  digest(): Buffer;
  digest(encoding: "hex" | "base64"): string;
  digest(encoding?: "hex" | "base64"): Buffer | string {
    if (this.done) throw new Error("Digest already called");
    this.done = true;
    const bytes = this.state.digest();
    const buf = Buffer.from(bytes);
    return encoding === undefined ? buf : buf.toString(encoding);
  }
}

export function createHash(algorithm: string): Hash {
  if (algorithm.toLowerCase() !== "sha256") {
    throw new Error(`createHash: only sha256 is available in the browser, got "${algorithm}"`);
  }
  return new Hash();
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}
