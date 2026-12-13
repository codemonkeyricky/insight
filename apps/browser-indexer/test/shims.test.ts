import { createHash } from "node:crypto";
import * as realFs from "node:fs";
import * as realOs from "node:os";
import * as realPath from "node:path";
import { Buffer as RealBuffer } from "node:buffer";
import * as realUrl from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Buffer } from "../src/shims/buffer.js";
import * as childProcess from "../src/shims/child_process.js";
import * as crypto from "../src/shims/crypto.js";
import * as fs from "../src/shims/fs.js";
import * as fsp from "../src/shims/fs-promises.js";
import { ALIASES, shimFor } from "../src/shims/index.js";
import { clearModules, createRequire, registerModule } from "../src/shims/module.js";
import * as os from "../src/shims/os.js";
import * as path from "../src/shims/path.js";
import { process as shimProcess } from "../src/shims/process.js";
import * as url from "../src/shims/url.js";
import { parseArgs } from "../src/shims/util.js";
import { gzipSync } from "../src/shims/zlib.js";
import { Worker } from "../src/shims/worker_threads.js";
import { EventEmitter } from "../src/shims/events.js";

const SHIMS_DIR = realUrl.fileURLToPath(new URL("../src/shims/", import.meta.url));
const REPO_ROOT = realUrl.fileURLToPath(new URL("../../../", import.meta.url));

/** The error code a call throws, or undefined when it does not throw. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
}

describe("path", () => {
  const inputs = ["", "/", "a", "a/b/", "/a/b/c", "/a/../b", "a/./b//c", "../x", "//a", "/a/b.txt", "a.", ".a", "..", "...", "x/y.tar.gz", "/a/b/..", "./", "/a//b///c/"];

  for (const fn of ["normalize", "dirname", "basename", "extname", "isAbsolute"] as const) {
    it(`${fn} matches node:path on a table of inputs`, () => {
      for (const input of inputs) {
        expect(path[fn](input), `${fn}(${JSON.stringify(input)})`).toEqual(realPath.posix[fn](input));
      }
    });
  }

  it("join matches node:path on pairs and empty parts", () => {
    const cases = [["a", "b"], ["/a", "../b"], ["", ""], ["a", ""], ["/", "x/"], ["a/", "/b"], ["./a", "b/./c"], ["/x"]];
    for (const args of cases) expect(path.join(...args)).toEqual(realPath.posix.join(...args));
  });

  it("basename with an extension matches node:path", () => {
    for (const [p, ext] of [["/a/b.js", ".js"], ["b.js", "b.js"], [".js", ".js"], ["/a/b/", ""], ["/a/c.tar.gz", ".gz"], ["/a/.js", ".js"]] as const) {
      expect(path.basename(p, ext)).toEqual(realPath.posix.basename(p, ext));
    }
  });

  it("relative and resolve match node:path on absolute inputs", () => {
    for (const [a, b] of [["/a/b", "/a/c"], ["/a", "/a"], ["/", "/x/y"], ["/x/y", "/"], ["/a/b/c", "/a/d"]] as const) {
      expect(path.relative(a, b)).toEqual(realPath.posix.relative(a, b));
    }
    for (const args of [["/a", "b", "../c"], ["/a/b/", ""], ["/x", "/y/z"], ["/"]]) {
      expect(path.resolve(...args)).toEqual(realPath.posix.resolve(...args));
    }
  });

  it("exports sep and posix", () => {
    expect(path.sep).toBe("/");
    expect(path.posix.join("a", "b")).toBe("a/b");
  });
});

describe("crypto", () => {
  const cases: Array<string | Uint8Array> = ["", "abc", "héllo wörld ✓", "x".repeat(100_000), new Uint8Array([0, 1, 2, 255])];

  it("createHash('sha256') hex digests match node:crypto for strings and bytes", () => {
    for (const input of cases) {
      const shim = crypto.createHash("sha256").update(input).digest("hex");
      expect(shim).toEqual(createHash("sha256").update(input).digest("hex"));
    }
  });

  it("chained updates hash the concatenation", () => {
    const shim = crypto.createHash("sha256").update("ab").update(new Uint8Array([99])).digest("hex");
    expect(shim).toEqual(createHash("sha256").update("abc").digest("hex"));
  });

  it("base64 digest matches node:crypto", () => {
    expect(crypto.createHash("sha256").update("abc").digest("base64")).toEqual(createHash("sha256").update("abc").digest("base64"));
  });

  it("rejects algorithms other than sha256", () => {
    expect(() => crypto.createHash("md5")).toThrow(/only sha256/);
  });

  it("randomUUID returns a v4-shaped UUID", () => {
    expect(crypto.randomUUID()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("fs (in memory) against node:fs", () => {
  const tmp = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), "bi-shims-"));
  const files: Record<string, string | Uint8Array> = {
    "a.txt": "hello",
    "Zed.txt": "z",
    "alpha.txt": "",
    "dir/b.bin": new Uint8Array([0, 200, 10, 13]),
    "dir/nested/c.txt": "nested",
  };

  beforeEach(() => {
    fs.resetFileSystem();
    fs.mountFiles(Object.fromEntries(Object.entries(files).map(([k, v]) => [`/w/${k}`, v])));
    // The same tree on the real disk, for comparison.
    realFs.rmSync(realPath.join(tmp, "w"), { recursive: true, force: true });
    for (const [k, v] of Object.entries(files)) {
      realFs.mkdirSync(realPath.dirname(realPath.join(tmp, "w", k)), { recursive: true });
      realFs.writeFileSync(realPath.join(tmp, "w", k), v);
    }
  });

  afterAll(() => {
    realFs.rmSync(tmp, { recursive: true, force: true });
  });

  it("existsSync matches node:fs for present and missing paths", () => {
    for (const k of ["a.txt", "dir", "dir/nested", "nope", "dir/nope.txt"]) {
      expect(fs.existsSync(`/w/${k}`), k).toBe(realFs.existsSync(realPath.join(tmp, "w", k)));
    }
  });

  it("readFileSync returns utf8 text and a Buffer of the same bytes without an encoding", () => {
    expect(fs.readFileSync("/w/a.txt", "utf8")).toEqual(realFs.readFileSync(realPath.join(tmp, "w/a.txt"), "utf8"));
    const shimBytes = fs.readFileSync("/w/dir/b.bin");
    expect(Buffer.isBuffer(shimBytes)).toBe(true);
    expect(Array.from(shimBytes as Uint8Array)).toEqual(Array.from(realFs.readFileSync(realPath.join(tmp, "w/dir/b.bin"))));
  });

  it("readFileSync errors carry ENOENT, and a directory gives EISDIR, as in node:fs", () => {
    expect(codeOf(() => fs.readFileSync("/w/missing"))).toBe("ENOENT");
    expect(codeOf(() => realFs.readFileSync(realPath.join(tmp, "w/missing")))).toBe("ENOENT");
    expect(codeOf(() => fs.readFileSync("/w/dir"))).toBe("EISDIR");
    expect(codeOf(() => realFs.readFileSync(realPath.join(tmp, "w/dir")))).toBe("EISDIR");
  });

  it("statSync reports size and kind, and throwIfNoEntry:false returns undefined", () => {
    const shim = fs.statSync("/w/dir/b.bin");
    const real = realFs.statSync(realPath.join(tmp, "w/dir/b.bin"));
    expect(shim.size).toBe(real.size);
    expect(shim.isFile()).toBe(true);
    expect(shim.isDirectory()).toBe(false);
    expect(fs.statSync("/w/dir").isDirectory()).toBe(true);
    expect(typeof shim.mtimeMs).toBe("number");
    expect(fs.statSync("/w/missing", { throwIfNoEntry: false })).toBeUndefined();
    expect(codeOf(() => fs.statSync("/w/missing"))).toBe("ENOENT");
  });

  it("readdirSync returns names sorted by code unit, equal to sorted node:fs output", () => {
    const real = [...realFs.readdirSync(realPath.join(tmp, "w"))].sort();
    const shim = fs.readdirSync("/w");
    expect(shim).toEqual(real);
    expect([...shim].sort()).toEqual(shim);
  });

  it("readdirSync withFileTypes reports the same names and kinds as node:fs", () => {
    const real = realFs.readdirSync(realPath.join(tmp, "w"), { withFileTypes: true }).map((d) => [d.name, d.isDirectory()]);
    const shim = fs.readdirSync("/w", { withFileTypes: true }).map((d) => [d.name, d.isDirectory()]);
    expect(shim.sort()).toEqual(real.sort());
  });

  it("mkdirSync recursive creates folders, and non-recursive without a parent gives ENOENT", () => {
    fs.mkdirSync("/w/x/y/z", { recursive: true });
    expect(fs.existsSync("/w/x/y/z")).toBe(true);
    expect(codeOf(() => fs.mkdirSync("/w/p/q"))).toBe("ENOENT");
    expect(codeOf(() => realFs.mkdirSync(realPath.join(tmp, "w/p/q")))).toBe("ENOENT");
  });

  it("writeFileSync round-trips bytes and needs an existing parent", () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);
    fs.writeFileSync("/w/bin", bytes);
    expect(Array.from(fs.readFileSync("/w/bin") as Uint8Array)).toEqual(Array.from(bytes));
    expect(codeOf(() => fs.writeFileSync("/w/nodir/f", "x"))).toBe("ENOENT");
    expect(codeOf(() => realFs.writeFileSync(realPath.join(tmp, "w/nodir/f"), "x"))).toBe("ENOENT");
  });

  it("renameSync moves a file and overwrites the target", () => {
    fs.renameSync("/w/a.txt", "/w/moved.txt");
    expect(fs.existsSync("/w/a.txt")).toBe(false);
    expect(fs.readFileSync("/w/moved.txt", "utf8")).toBe("hello");
    fs.writeFileSync("/w/tmp.json", "{}");
    fs.renameSync("/w/tmp.json", "/w/moved.txt");
    expect(fs.readFileSync("/w/moved.txt", "utf8")).toBe("{}");
    expect(codeOf(() => fs.renameSync("/w/none", "/w/x"))).toBe("ENOENT");
  });

  it("renameSync moves a folder with everything under it", () => {
    fs.renameSync("/w/dir", "/w/dir2");
    expect(fs.readdirSync("/w/dir2")).toEqual(["b.bin", "nested"]);
    expect(fs.readFileSync("/w/dir2/nested/c.txt", "utf8")).toBe("nested");
    expect(fs.existsSync("/w/dir")).toBe(false);
  });

  it("rmSync recursive removes a folder tree; without recursive a folder gives the same code as node:fs", () => {
    expect(codeOf(() => fs.rmSync("/w/dir"))).toBe("ERR_FS_EISDIR");
    expect(codeOf(() => realFs.rmSync(realPath.join(tmp, "w/dir")))).toBe("ERR_FS_EISDIR");
    fs.rmSync("/w/dir", { recursive: true });
    expect(fs.existsSync("/w/dir/nested/c.txt")).toBe(false);
    expect(fs.existsSync("/w/dir")).toBe(false);
  });

  it("rmSync of a missing path throws ENOENT unless force is set", () => {
    expect(codeOf(() => fs.rmSync("/w/missing"))).toBe("ENOENT");
    expect(codeOf(() => fs.rmSync("/w/missing", { force: true }))).toBeUndefined();
  });

  it("utimesSync sets mtime as node:fs does for a Date and for seconds, and throws ENOENT for a missing path", () => {
    const when = new Date("2020-01-02T03:04:05Z");
    fs.utimesSync("/w/a.txt", when, when);
    realFs.utimesSync(realPath.join(tmp, "w/a.txt"), when, when);
    expect(fs.statSync("/w/a.txt").mtimeMs).toBe(realFs.statSync(realPath.join(tmp, "w/a.txt")).mtimeMs);
    fs.utimesSync("/w/dir", 1577934245, 1577934245);
    expect(fs.statSync("/w/dir").mtimeMs).toBe(1577934245000);
    expect(codeOf(() => fs.utimesSync("/w/missing", when, when))).toBe("ENOENT");
  });

  it("realpathSync returns the path and throws for a missing one", () => {
    expect(fs.realpathSync("/w/./a.txt")).toBe("/w/a.txt");
    expect(codeOf(() => fs.realpathSync("/w/missing"))).toBe("ENOENT");
  });

  it("openSync, readSync and closeSync read a byte range like node:fs", () => {
    const fd = fs.openSync("/w/a.txt");
    const buf = new Uint8Array(4);
    const n = fs.readSync(fd, buf, 0, 4, 2);
    fs.closeSync(fd);
    const realFd = realFs.openSync(realPath.join(tmp, "w/a.txt"), "r");
    const realBuf = RealBuffer.alloc(4);
    const realN = realFs.readSync(realFd, realBuf, 0, 4, 2);
    realFs.closeSync(realFd);
    expect(n).toBe(realN);
    expect(Array.from(buf.subarray(0, n))).toEqual(Array.from(realBuf.subarray(0, realN)));
    expect(codeOf(() => fs.closeSync(fd))).toBe("EBADF");
  });

  it("mkdtempSync creates a unique folder under the prefix", () => {
    const d = fs.mkdtempSync("/w/tmp-");
    expect(d.startsWith("/w/tmp-")).toBe(true);
    expect(fs.existsSync(d)).toBe(true);
    expect(fs.mkdtempSync("/w/tmp-")).not.toBe(d);
  });

  it("mountFiles accepts a Map and replaces an existing file", () => {
    fs.mountFiles(new Map([["/w/a.txt", "new"]]));
    expect(fs.readFileSync("/w/a.txt", "utf8")).toBe("new");
  });

  it("fs/promises readFile resolves with the same content as readFileSync", async () => {
    expect(await fsp.readFile("/w/a.txt", "utf8")).toBe("hello");
    expect(Array.from((await fsp.readFile("/w/dir/b.bin")) as Uint8Array)).toEqual([0, 200, 10, 13]);
  });

  it("resetFileSystem empties the tree back to /", () => {
    fs.resetFileSystem();
    expect(fs.existsSync("/w")).toBe(false);
    expect(fs.existsSync("/")).toBe(true);
  });
});

describe("url", () => {
  const paths = ["/tmp/a b.txt", "/x/ü.md", "/x/100%.txt", "/a#b?c.txt", "/x/y/z"];

  it("pathToFileURL and fileURLToPath agree with node:url", () => {
    for (const p of paths) {
      expect(url.pathToFileURL(p).href).toBe(realUrl.pathToFileURL(p).href);
      expect(url.fileURLToPath(url.pathToFileURL(p))).toBe(p);
      expect(url.fileURLToPath(realUrl.pathToFileURL(p).href)).toBe(p);
    }
  });

  it("fileURLToPath rejects a non-file URL", () => {
    expect(() => url.fileURLToPath("https://example.com/a")).toThrow(/file/);
  });
});

describe("os, process and buffer", () => {
  it("os returns string folders; the home folder is fixed and the temp folder is /tmp", () => {
    expect(typeof os.homedir()).toBe("string");
    expect(os.homedir()).toBe(os.HOME_DIR);
    expect(os.tmpdir()).toBe("/tmp");
  });

  it("process is marked as a browser and has a virtual cwd", () => {
    expect(shimProcess.browser).toBe(true);
    expect(shimProcess.cwd()).toBe("/");
    expect(shimProcess.env).toEqual({});
    expect(typeof shimProcess.pid).toBe("number");
  });

  it("Buffer round trips match node:buffer", () => {
    const text = "héllo ✓";
    expect(Buffer.from(text).toString("utf8")).toBe(text);
    expect(Buffer.from(text).toString("hex")).toBe(RealBuffer.from(text).toString("hex"));
    expect(Buffer.from(text).toString("base64")).toBe(RealBuffer.from(text).toString("base64"));
    expect(Buffer.from(RealBuffer.from(text).toString("hex"), "hex").toString("utf8")).toBe(text);
    expect(Buffer.byteLength(text)).toBe(RealBuffer.byteLength(text));
    expect(Array.from(Buffer.alloc(3, 7))).toEqual([7, 7, 7]);
    expect(Buffer.concat([Buffer.from("ab"), Buffer.from("cd")]).toString("utf8")).toBe("abcd");
    expect(Buffer.isBuffer(Buffer.from("x"))).toBe(true);
    expect(Buffer.isBuffer(new Uint8Array(1))).toBe(false);
    const sub = Buffer.from("hello").subarray(1, 3);
    expect(Buffer.isBuffer(sub)).toBe(true);
    expect(sub.toString("utf8")).toBe("el");
  });
});

describe("events", () => {
  it("EventEmitter delivers emits to on and once listeners", () => {
    const e = new EventEmitter();
    const seen: unknown[] = [];
    e.on("x", (v) => seen.push(["on", v]));
    e.once("x", (v) => seen.push(["once", v]));
    expect(e.emit("x", 1)).toBe(true);
    e.emit("x", 2);
    expect(seen).toEqual([["on", 1], ["once", 1], ["on", 2]]);
    expect(e.emit("none")).toBe(false);
  });
});

describe("module registry", () => {
  it("createRequire returns a require that reads registered modules and throws clearly for others", () => {
    const req = createRequire(import.meta.url);
    registerModule("fake-lib", { answer: 42 });
    expect((req("fake-lib") as { answer: number }).answer).toBe(42);
    expect(req.resolve("fake-lib")).toBe("/node_modules/fake-lib/index.js");
    expect(() => req("not-registered")).toThrow(/not registered/);
    clearModules();
    expect(() => req("fake-lib")).toThrow(/not registered/);
  });
});

describe("stubs throw when called, never at import", () => {
  it("child_process, worker_threads, zlib and util throw on use", () => {
    expect(() => childProcess.execFileSync("git", ["status"])).toThrow(/not available in the browser/);
    expect(() => new Worker("./w.js")).toThrow(/not available in the browser/);
    expect(() => gzipSync("text")).toThrow(/not available in the browser/);
    expect(() => parseArgs({})).toThrow(/not available in the browser/);
  });
});

describe("alias table", () => {
  it("maps every node: builtin the repo imports to a shim file that exists", () => {
    for (const spec of ["node:fs", "node:fs/promises", "node:path", "node:url", "node:os", "node:crypto", "node:module", "node:child_process", "node:worker_threads", "node:zlib", "node:util", "node:buffer", "node:process"]) {
      const file = shimFor(spec);
      expect(file, spec).toBeDefined();
      expect(realFs.existsSync(realPath.join(SHIMS_DIR, file as string)), file).toBe(true);
    }
    expect(shimFor("fs")).toBe(shimFor("node:fs"));
  });

  it("covers every node: import in the indexer, the plugins, the server and the export app", () => {
    const roots = ["packages/core", "packages/lens", "packages/frontend", "apps/server/src", "apps/export/src"].map((r) =>
      realPath.join(REPO_ROOT, r),
    );
    const specs = new Set<string>();
    const walk = (dir: string): void => {
      if (!realFs.existsSync(dir)) return;
      for (const entry of realFs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test" || entry.name === "fixtures") continue;
        const full = realPath.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
          const text = realFs.readFileSync(full, "utf8");
          for (const m of text.matchAll(/(?:from\s+|import\(\s*)["']((?:node:)?[a-z_/]+)["']/g)) {
            const spec = m[1] as string;
            if (spec.startsWith("node:")) specs.add(spec);
          }
        }
      }
    };
    for (const root of roots) walk(root);
    expect(specs.size).toBeGreaterThan(5);
    const missing = [...specs].filter((s) => shimFor(s) === undefined);
    expect(missing, missing.join(", ")).toEqual([]);
    expect(Object.keys(ALIASES)).toContain("node:fs");
  });
});
