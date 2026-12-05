/**
 * A minimal Buffer: a Uint8Array subclass with the static and instance methods the indexer uses (alloc, from,
 * byteLength, isBuffer, concat, toString for utf8, hex and base64). The bundler makes it the global Buffer.
 */

export type BufferEncoding = "utf8" | "utf-8" | "hex" | "base64";

function normalizeEncoding(encoding: string | undefined): "utf8" | "hex" | "base64" {
  const e = (encoding ?? "utf8").toLowerCase();
  if (e === "utf8" || e === "utf-8") return "utf8";
  if (e === "hex" || e === "base64") return e;
  throw new TypeError(`Unknown encoding: ${encoding}`);
}

function encodeString(text: string, encoding: string | undefined): Uint8Array {
  switch (normalizeEncoding(encoding)) {
    case "utf8":
      return new TextEncoder().encode(text);
    case "hex": {
      const out: number[] = [];
      for (let i = 0; i + 1 < text.length; i += 2) {
        const byte = Number.parseInt(text.slice(i, i + 2), 16);
        if (Number.isNaN(byte)) break;
        out.push(byte);
      }
      return Uint8Array.from(out);
    }
    case "base64": {
      const bin = atob(text);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
  }
}

/** Views a Uint8Array as a Buffer without copying. */
function asBuffer(bytes: Uint8Array): Buffer {
  return new Buffer(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
}

// Buffer.from takes Node's (data, encoding) signature, which is not assignable to Uint8Array.from on the static side.
// @ts-expect-error static side differs from Uint8Array by design
export class Buffer extends Uint8Array {
  static alloc(size: number, fill = 0): Buffer {
    const buf = new Buffer(size);
    if (fill !== 0) buf.fill(fill);
    return buf;
  }

  static from(data: string | ArrayLike<number> | ArrayBufferLike, encoding?: string): Buffer {
    if (typeof data === "string") {
      return asBuffer(encodeString(data, encoding));
    }
    if (data instanceof ArrayBuffer) return new Buffer(data);
    return asBuffer(Uint8Array.from(data as ArrayLike<number>));
  }

  static byteLength(data: string | ArrayBufferView | ArrayBufferLike, encoding?: string): number {
    if (typeof data === "string") return encodeString(data, encoding).byteLength;
    return data.byteLength;
  }

  static isBuffer(value: unknown): value is Buffer {
    return value instanceof Buffer;
  }

  static concat(list: readonly Uint8Array[], totalLength?: number): Buffer {
    const total = totalLength ?? list.reduce((n, b) => n + b.byteLength, 0);
    const out = Buffer.alloc(total);
    let at = 0;
    for (const part of list) {
      if (at >= total) break;
      out.set(part.subarray(0, Math.min(part.byteLength, total - at)), at);
      at += part.byteLength;
    }
    return out;
  }

  toString(encoding?: string, start = 0, end = this.byteLength): string {
    const bytes = this.subarray(start, end);
    switch (normalizeEncoding(encoding)) {
      case "utf8":
        return new TextDecoder("utf-8").decode(bytes);
      case "hex": {
        let out = "";
        for (const b of bytes) out += b.toString(16).padStart(2, "0");
        return out;
      }
      case "base64": {
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin);
      }
    }
  }
}
