// A streaming tar reader for the private archive: ustar headers with the prefix field, pax extended headers ("x", and the
// global "g", which is ignored), GNU long names and long link names ("L", "K"). It reads one block at a time and never
// holds the archive: an entry's bytes come out in chunks through EntryBody. A stream that ends early is an upstream error.
import { SourceError } from "./types.js";

const BLOCK = 512;
/** Largest pax or GNU metadata record accepted. A longer one is a corrupt or hostile archive. */
const MAX_META_BYTES = 1024 * 1024;
const CHUNK = 64 * 1024;
const utf8 = new TextDecoder("utf-8");

export interface TarEntry {
  /** The full name, after pax and GNU long names are applied. Not normalized. */
  path: string;
  size: number;
  /** The typeflag: "0" or "7" regular, "1" hardlink, "2" symlink, "5" directory, and so on. */
  type: string;
  linkname: string;
}

function truncated(): SourceError {
  return new SourceError("upstream", "the archive is truncated");
}

function corrupt(what: string): SourceError {
  return new SourceError("upstream", `the archive is corrupt: ${what}`);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Reads a byte stream by exact counts. Chunks are views into the stream's own arrays, and are not reused. */
export class ByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private current: Uint8Array = new Uint8Array(0);
  private pos = 0;
  private finished = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  private available(): number {
    return this.current.byteLength - this.pos;
  }

  /** Loads the next non-empty chunk. False at the end of the stream. */
  private async refill(): Promise<boolean> {
    while (!this.finished) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.finished = true;
        return false;
      }
      if (value.byteLength === 0) continue;
      this.current = value;
      this.pos = 0;
      return true;
    }
    return false;
  }

  /** Up to `max` bytes from the stream, or null at its end. */
  async readChunk(max: number): Promise<Uint8Array | null> {
    if (this.available() === 0 && !(await this.refill())) return null;
    const n = Math.min(max, this.available());
    const out = this.current.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** Exactly `n` bytes. The stream ending first is truncated. */
  async readExact(n: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let need = n;
    while (need > 0) {
      const part = await this.readChunk(need);
      if (part === null) throw truncated();
      parts.push(part);
      need -= part.byteLength;
    }
    return concatBytes(parts);
  }

  async skip(n: number): Promise<void> {
    let need = n;
    while (need > 0) {
      const part = await this.readChunk(need);
      if (part === null) throw truncated();
      need -= part.byteLength;
    }
  }

  /** The next 512-byte block, or null when the stream ends exactly at a block boundary. */
  async nextBlock(): Promise<Uint8Array | null> {
    if (this.available() === 0 && !(await this.refill())) return null;
    return this.readExact(BLOCK);
  }

  /** Reads the stream to its end, so the decompressor checks its trailer. */
  async drain(): Promise<void> {
    while ((await this.readChunk(CHUNK)) !== null) {
      // discarded
    }
  }

  /** Cancels the stream (on an early stop, so the connection closes). Errors are ignored. */
  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // already closed or errored
    }
  }
}

/** The bytes of one entry. `finish` reads past whatever was not consumed, and the padding to the next block. */
export class EntryBody {
  private remaining: number;

  constructor(
    private readonly reader: ByteReader,
    readonly size: number,
  ) {
    this.remaining = size;
  }

  /** The next bytes of the entry (at most `max`), or null when none are left. */
  async next(max: number): Promise<Uint8Array | null> {
    if (this.remaining === 0) return null;
    const part = await this.reader.readChunk(Math.min(max, this.remaining));
    if (part === null) throw truncated();
    this.remaining -= part.byteLength;
    return part;
  }

  /** All the entry's bytes, in one new array. */
  async readAll(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (let part = await this.next(CHUNK); part !== null; part = await this.next(CHUNK)) parts.push(part);
    return concatBytes(parts);
  }

  async finish(): Promise<void> {
    await this.reader.skip(this.remaining);
    this.remaining = 0;
    await this.reader.skip((BLOCK - (this.size % BLOCK)) % BLOCK);
  }
}

/** Parses a tar octal field (spaces and NULs around the digits). */
function parseOctal(field: Uint8Array): number {
  let value = 0;
  let digits = 0;
  for (const byte of field) {
    if (byte === 0 || byte === 0x20) {
      if (digits > 0) break;
      continue;
    }
    if (byte < 0x30 || byte > 0x37) throw corrupt("bad octal field");
    value = value * 8 + (byte - 0x30);
    digits += 1;
  }
  if (!Number.isSafeInteger(value)) throw corrupt("field out of range");
  return value;
}

/** A size field: octal, or base-256 when the high bit of the first byte is set (sizes past 8 GiB). */
function parseNumeric(field: Uint8Array): number {
  if ((field[0] ?? 0) & 0x80) {
    let value = 0;
    for (let i = 1; i < field.length; i++) value = value * 256 + (field[i] ?? 0);
    if (!Number.isSafeInteger(value)) throw corrupt("size out of range");
    return value;
  }
  return parseOctal(field);
}

/** A NUL-terminated string within a field. */
function cString(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  while (end < offset + length && block[end] !== 0) end += 1;
  return utf8.decode(block.subarray(offset, end));
}

interface Header {
  name: string;
  prefix: string;
  size: number;
  type: string;
  linkname: string;
}

function parseHeader(block: Uint8Array): Header {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
  if (parseOctal(block.subarray(148, 156)) !== sum) throw corrupt("bad header checksum");
  const ustar = block[257] === 0x75 && block[258] === 0x73 && block[259] === 0x74 && block[260] === 0x61 && block[261] === 0x72 && block[262] === 0;
  const typeByte = block[156] ?? 0;
  return {
    name: cString(block, 0, 100),
    prefix: ustar ? cString(block, 345, 155) : "",
    size: parseNumeric(block.subarray(124, 136)),
    type: typeByte === 0 ? "0" : String.fromCharCode(typeByte),
    linkname: cString(block, 157, 100),
  };
}

/** Parses pax records: "<length> key=value\n", the length counting the whole record in bytes. */
export function parsePax(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.byteLength) {
    const space = data.indexOf(0x20, i);
    if (space < 0) throw corrupt("bad pax record");
    const len = Number(utf8.decode(data.subarray(i, space)));
    if (!Number.isInteger(len) || len <= 0 || i + len > data.byteLength) throw corrupt("bad pax record length");
    const record = data.subarray(space + 1, i + len);
    if (record[record.byteLength - 1] !== 0x0a) throw corrupt("bad pax record");
    const eq = record.indexOf(0x3d);
    if (eq > 0) out[utf8.decode(record.subarray(0, eq))] = utf8.decode(record.subarray(eq + 1, record.byteLength - 1));
    i += len;
  }
  return out;
}

/** The data of a metadata entry (pax, long name), with its padding read. */
async function readMeta(reader: ByteReader, size: number): Promise<Uint8Array> {
  if (size > MAX_META_BYTES) throw corrupt("metadata record too large");
  const data = await reader.readExact(size);
  await reader.skip((BLOCK - (size % BLOCK)) % BLOCK);
  return data;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

/**
 * Walks the entries of a tar stream. `visit` gets each entry with its body; whatever it does not read is skipped. The
 * walk ends at the end-of-archive block or the end of the stream, and then reads the stream to its end.
 */
export async function walkTar(reader: ByteReader, visit: (entry: TarEntry, body: EntryBody) => Promise<void>): Promise<void> {
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;
  for (;;) {
    const block = await reader.nextBlock();
    if (block === null || isZeroBlock(block)) break;
    const header = parseHeader(block);
    if (header.type === "x") {
      pax = parsePax(await readMeta(reader, header.size));
      continue;
    }
    if (header.type === "g") {
      await readMeta(reader, header.size);
      continue;
    }
    if (header.type === "L") {
      longName = utf8.decode(await readMeta(reader, header.size)).replace(/\0+$/, "");
      continue;
    }
    if (header.type === "K") {
      longLink = utf8.decode(await readMeta(reader, header.size)).replace(/\0+$/, "");
      continue;
    }
    let size = header.size;
    if (pax["size"] !== undefined) {
      size = Number(pax["size"]);
      if (!Number.isSafeInteger(size) || size < 0) throw corrupt("bad pax size");
    }
    const prefixed = header.prefix === "" ? header.name : `${header.prefix}/${header.name}`;
    const entry: TarEntry = {
      path: pax["path"] ?? longName ?? prefixed,
      size,
      type: header.type,
      linkname: pax["linkpath"] ?? longLink ?? header.linkname,
    };
    const body = new EntryBody(reader, size);
    await visit(entry, body);
    await body.finish();
    pax = {};
    longName = undefined;
    longLink = undefined;
  }
  await reader.drain();
}
