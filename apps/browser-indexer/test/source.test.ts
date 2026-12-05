// The source layer with a fake fetch only (no network). Public reads go through a fake GitHub; private reads go through a
// real tarball built with the system tar command and gzipped here.
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LIMITS,
  SourceError,
  fetchPrivateRepo,
  fetchPublicRepo,
  parseRepoInput,
  type SourceFile,
  type SourceLimits,
} from "../src/source/index.js";

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
const NAME = `${API}/repos/octo/hello`;
const SHA = "0123456789abcdef0123456789abcdef01234567";
const RAW_PREFIX = `${RAW}/octo/hello/${SHA}/`;

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** A fake fetch that records every URL it is asked for. */
function recorder(handler: Handler): { fetch: (url: string, init?: RequestInit) => Promise<Response>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push(url);
      return handler(url, init);
    },
  };
}

interface Blob {
  path: string;
  mode?: string;
  type?: string;
  size?: number;
}

function blob(path: string, size: number, mode = "100644"): Blob {
  return { path, mode, type: "blob", size };
}

/** A fake GitHub for one repository: its API (repo, commit, tree) and its raw files. */
function github(opts: { tree: Blob[]; contents?: Record<string, string>; truncated?: boolean }): Handler {
  return (url) => {
    if (url === NAME) return json({ default_branch: "main", private: false, size: 10 });
    if (url.startsWith(`${NAME}/commits/`)) return json({ sha: SHA });
    if (url === `${NAME}/git/trees/${SHA}?recursive=1`) {
      return json({ sha: SHA, truncated: opts.truncated ?? false, tree: opts.tree });
    }
    if (url.startsWith(RAW_PREFIX)) {
      const rel = decodeURIComponent(url.slice(RAW_PREFIX.length));
      const text = opts.contents?.[rel];
      return text === undefined ? new Response("not found", { status: 404 }) : new Response(text, { status: 200 });
    }
    return new Response("unexpected request", { status: 500 });
  };
}

async function caught(promise: Promise<unknown>): Promise<SourceError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof SourceError) return err;
    throw err;
  }
  throw new Error("expected the read to fail");
}

const apiCalls = (calls: string[]): string[] => calls.filter((u) => u.startsWith(API));
const rawCalls = (calls: string[]): string[] => calls.filter((u) => u.startsWith(RAW));
const noSleep = async (): Promise<void> => undefined;

describe("public repositories", () => {
  const tree: Blob[] = [
    { path: "src", type: "tree" },
    blob("src/index.ts", 21),
    blob("README.md", 8),
    blob("logo.png", 4),
    blob("docs/my file #1.md", 15),
    blob("node_modules/left-pad/index.js", 5),
    blob("link", 5, "120000"),
    blob(".claude/worktrees/bi-f/x.ts", 3),
  ];
  const contents: Record<string, string> = {
    "src/index.ts": "export const a = 1;\n",
    "README.md": "# hello\n",
    "docs/my file #1.md": "spaces and hash\n",
  };

  it("reads text files, lists binary without downloading, skips the hosted folders and symlinks, in 3 API calls", async () => {
    const { fetch, calls } = recorder(github({ tree, contents }));
    const result = await fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep });

    expect(result.owner).toBe("octo");
    expect(result.repo).toBe("hello");
    expect(result.sha).toBe(SHA);
    expect(result.private).toBe(false);
    expect(result.files.map((f) => f.path)).toEqual(["src/index.ts", "README.md", "logo.png", "docs/my file #1.md"]);
    const logo = result.files.find((f) => f.path === "logo.png") as SourceFile;
    expect(logo.bytes).toBeNull();
    expect(logo.size).toBe(4);
    const readme = result.files.find((f) => f.path === "README.md") as SourceFile;
    expect(new TextDecoder().decode(readme.bytes ?? new Uint8Array())).toBe("# hello\n");
    expect(result.skipped).toEqual([
      { path: "node_modules/left-pad/index.js", reason: "node_modules folder" },
      { path: "link", reason: "symlink" },
      { path: ".claude/worktrees/bi-f/x.ts", reason: "git worktree" },
    ]);
    expect(apiCalls(calls)).toHaveLength(3);
    expect(rawCalls(calls)).toHaveLength(3);
    expect(rawCalls(calls).some((u) => u.includes("logo.png"))).toBe(false);
  });

  it("encodes each path segment of a raw URL (spaces and #)", async () => {
    const { fetch, calls } = recorder(github({ tree, contents }));
    const result = await fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep });
    const note = result.files.find((f) => f.path === "docs/my file #1.md");
    expect(note?.bytes).not.toBeNull();
    expect(calls).toContain(`${RAW_PREFIX}docs/my%20file%20%231.md`);
  });

  it("resolves a ref to its commit sha and keeps the ref", async () => {
    const { fetch, calls } = recorder(github({ tree: [blob("README.md", 8)], contents: { "README.md": "# hello\n" } }));
    const result = await fetchPublicRepo({ owner: "octo", repo: "hello", ref: "release/v1.2", fetch, sleep: noSleep });
    expect(result.ref).toBe("release/v1.2");
    expect(result.sha).toBe(SHA);
    expect(calls).toContain(`${NAME}/commits/release/v1.2`);
    expect(apiCalls(calls)).toHaveLength(3);
  });

  it("fails with truncated when GitHub truncates the tree, before any download", async () => {
    const { fetch, calls } = recorder(github({ tree, contents, truncated: true }));
    const err = await caught(fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep }));
    expect(err.code).toBe("truncated");
    expect(rawCalls(calls)).toHaveLength(0);
  });

  it("checks the file count cap before any download", async () => {
    const { fetch, calls } = recorder(github({ tree: [blob("a.ts", 1), blob("b.ts", 1), blob("c.ts", 1)], contents: {} }));
    const err = await caught(
      fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep, limits: { maxFiles: 2 } }),
    );
    expect(err.code).toBe("too_large");
    expect(rawCalls(calls)).toHaveLength(0);
  });

  it("checks the total byte cap before any download, and skips files over the per-file cap without counting them", async () => {
    const big = [blob("a.ts", 60), blob("b.ts", 60)];
    const first = recorder(github({ tree: big, contents: {} }));
    const err = await caught(
      fetchPublicRepo({ owner: "octo", repo: "hello", fetch: first.fetch, sleep: noSleep, limits: { maxTotalBytes: 100 } }),
    );
    expect(err.code).toBe("too_large");
    expect(rawCalls(first.calls)).toHaveLength(0);

    const over = recorder(github({ tree: [blob("huge.ts", 5000), blob("ok.ts", 10)], contents: { "ok.ts": "0123456789" } }));
    const result = await fetchPublicRepo({
      owner: "octo",
      repo: "hello",
      fetch: over.fetch,
      sleep: noSleep,
      limits: { maxFileBytes: 1000, maxTotalBytes: 10 },
    });
    expect(result.files.map((f) => f.path)).toEqual(["ok.ts"]);
    expect(result.skipped).toEqual([{ path: "huge.ts", reason: "over 1000 bytes" }]);
  });

  it("applies the default limits when none are given", async () => {
    expect(DEFAULT_LIMITS).toEqual({ maxFiles: 10_000, maxFileBytes: 1024 * 1024, maxTotalBytes: 200 * 1024 * 1024 });
  });

  it("maps a rate-limited API answer to rate_limited with the wait in seconds, without retrying", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(1_800_000_000_000));
    try {
      const { fetch, calls } = recorder(() =>
        json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800001800" }),
      );
      const err = await caught(fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep }));
      expect(err.code).toBe("rate_limited");
      expect(err.retryAfter).toBe(1800);
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a zero wait when the rate-limit reset is already in the past", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(1_800_000_000_000));
    try {
      const { fetch } = recorder(() =>
        json({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1799999880" }),
      );
      const err = await caught(fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep }));
      expect(err.code).toBe("rate_limited");
      expect(err.retryAfter).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps a missing repository to not_found", async () => {
    const { fetch } = recorder(() => json({ message: "Not Found" }, 404));
    const err = await caught(fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep }));
    expect(err.code).toBe("not_found");
  });

  it("retries a 500 raw download and then succeeds, backing off", async () => {
    const base = github({ tree: [blob("README.md", 8)], contents: { "README.md": "# hello\n" } });
    let rawHits = 0;
    const { fetch } = recorder((url, init) => {
      if (url.startsWith(RAW_PREFIX)) {
        rawHits += 1;
        if (rawHits === 1) return new Response("busy", { status: 500 });
      }
      return base(url, init);
    });
    const sleeps: number[] = [];
    const result = await fetchPublicRepo({
      owner: "octo",
      repo: "hello",
      fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(rawHits).toBe(2);
    expect(sleeps).toEqual([500]);
    expect(new TextDecoder().decode(result.files[0]?.bytes ?? new Uint8Array())).toBe("# hello\n");
  });

  it("honours retry-after on a 429 before retrying", async () => {
    const base = github({ tree: [blob("README.md", 8)], contents: { "README.md": "# hello\n" } });
    let rawHits = 0;
    const { fetch } = recorder((url, init) => {
      if (url.startsWith(RAW_PREFIX)) {
        rawHits += 1;
        if (rawHits === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
      }
      return base(url, init);
    });
    const sleeps: number[] = [];
    await fetchPublicRepo({
      owner: "octo",
      repo: "hello",
      fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([2000]);
  });

  it("fails with upstream once the retries are exhausted", async () => {
    const base = github({ tree: [blob("README.md", 8)], contents: { "README.md": "# hello\n" } });
    const { fetch, calls } = recorder((url, init) => (url.startsWith(RAW_PREFIX) ? new Response("down", { status: 503 }) : base(url, init)));
    const sleeps: number[] = [];
    const err = await caught(
      fetchPublicRepo({
        owner: "octo",
        repo: "hello",
        fetch,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    );
    expect(err.code).toBe("upstream");
    expect(rawCalls(calls)).toHaveLength(4);
    expect(sleeps).toEqual([500, 1000, 2000]);
  });

  it("fails with network once the network errors are exhausted", async () => {
    const base = github({ tree: [blob("README.md", 8)], contents: { "README.md": "# hello\n" } });
    const { fetch } = recorder((url, init) => {
      if (url.startsWith(RAW_PREFIX)) throw new TypeError("fetch failed");
      return base(url, init);
    });
    const err = await caught(fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep }));
    expect(err.code).toBe("network");
  });

  it("stops every request when the signal is aborted before the read", async () => {
    const { fetch, calls } = recorder(github({ tree: [blob("README.md", 8)], contents: { "README.md": "# hello\n" } }));
    const err = await caught(
      fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep, signal: AbortSignal.abort() }),
    );
    expect(err.code).toBe("aborted");
    expect(calls).toHaveLength(0);
  });

  it("stops the download when the signal aborts during it", async () => {
    const controller = new AbortController();
    const base = github({ tree: [blob("a.ts", 1), blob("b.ts", 1)], contents: { "a.ts": "a", "b.ts": "b" } });
    const { fetch, calls } = recorder((url, init) => {
      if (url.startsWith(RAW_PREFIX)) {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      }
      return base(url, init);
    });
    const err = await caught(
      fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep, signal: controller.signal }),
    );
    expect(err.code).toBe("aborted");
    expect(rawCalls(calls).length).toBeLessThanOrEqual(2);
  });

  it("maps a private repository on the public path to not_found", async () => {
    const { fetch } = recorder(() => json({ default_branch: "main", private: true }));
    const err = await caught(fetchPublicRepo({ owner: "octo", repo: "hello", fetch, sleep: noSleep }));
    expect(err.code).toBe("not_found");
  });

  it("reports progress through the download", async () => {
    const events: string[] = [];
    const { fetch } = recorder(github({ tree: [blob("README.md", 8)], contents: { "README.md": "# hello\n" } }));
    await fetchPublicRepo({
      owner: "octo",
      repo: "hello",
      fetch,
      sleep: noSleep,
      onProgress: (p) => events.push(`${p.phase}:${p.done}`),
    });
    expect(events).toContain("download:1");
    expect(events).toContain("list:1");
  });
});

describe("input parsing", () => {
  it("accepts owner/repo and github.com URLs and rejects the rest", () => {
    expect(parseRepoInput("Octo/Hello")).toEqual({ owner: "octo", repo: "hello" });
    expect(parseRepoInput("https://github.com/octo/hello.git")).toEqual({ owner: "octo", repo: "hello" });
    expect(parseRepoInput("https://github.com/octo/hello/tree/main/docs")).toEqual({
      owner: "octo",
      repo: "hello",
      ref: "main/docs",
    });
    expect(() => parseRepoInput("http://github.com/octo/hello")).toThrow(SourceError);
    expect(() => parseRepoInput("octo")).toThrow(SourceError);
    expect(() => parseRepoInput("https://github.com/octo/hello?x=1")).toThrow(SourceError);
  });
});

// --- private repositories -----------------------------------------------------------------------------------------

const TOP = "octo-hello-0123456789abcdef0123456789abcdef01234567";
const LONG_PATH = `deep/${"a".repeat(60)}/${"b".repeat(60)}/leaf.ts`;
const BINARY = new Uint8Array([0, 1, 2, 255, 254, 0, 7]);
const TEXT = "export const x = 1;\n";
const BIG = "z".repeat(2048);
const scratch: string[] = [];

/** Builds the repository tree and an archive of it with the system tar, then gzips it. */
function buildArchive(format: "gnu" | "pax" | "ustar"): { gz: Uint8Array; top: string } {
  const root = mkdtempSync(join(tmpdir(), "bi-f-source-"));
  scratch.push(root);
  const top = join(root, TOP);
  mkdirSync(join(top, "src"), { recursive: true });
  mkdirSync(join(top, "notes"), { recursive: true });
  mkdirSync(join(top, "deep", "a".repeat(60), "b".repeat(60)), { recursive: true });
  writeFileSync(join(top, "src", "index.ts"), TEXT);
  writeFileSync(join(top, "README.md"), "# hello\n");
  writeFileSync(join(top, "logo.png"), BINARY);
  writeFileSync(join(top, "big.txt"), BIG);
  writeFileSync(join(top, LONG_PATH), "long\n");
  writeFileSync(join(top, "notes", "my file #1.md"), "spaces and hash\n");
  symlinkSync("src/index.ts", join(top, "link.ts"));
  linkSync(join(top, "README.md"), join(top, "hard.md"));
  const tarPath = join(root, "archive.tar");
  execFileSync("tar", [`--format=${format}`, "-cf", tarPath, "-C", root, TOP]);
  return { gz: new Uint8Array(gzipSync(readFileSync(tarPath))), top };
}

function archiveFake(gz: Uint8Array, status = 200): { fetch: (url: string, init?: RequestInit) => Promise<Response>; calls: string[]; inits: (RequestInit | undefined)[] } {
  const calls: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  return {
    calls,
    inits,
    fetch: async (url, init) => {
      calls.push(url);
      inits.push(init);
      return new Response(gz, { status, headers: { "content-type": "application/gzip" } });
    },
  };
}

function mustRead(file: SourceFile | undefined): Uint8Array {
  if (file?.bytes === undefined || file.bytes === null) throw new Error(`no bytes for ${file?.path}`);
  return file.bytes;
}

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("private repositories", () => {
  for (const format of ["gnu", "pax", "ustar"] as const) {
    it(`unpacks a ${format} tarball: strips the top folder, keeps long paths and bytes, skips links and lists binaries`, async () => {
      const { gz, top } = buildArchive(format);
      const { fetch, calls, inits } = archiveFake(gz);
      const sha = SHA;
      const result = await fetchPrivateRepo({ owner: "octo", repo: "hello", sha, fetch, origin: "https://app.example" });

      expect(result.private).toBe(true);
      expect(result.sha).toBe(sha);
      expect(calls[0]).toBe(`https://app.example/api/private/archive?owner=octo&repo=hello&sha=${sha}`);
      expect(inits[0]?.credentials).toBe("same-origin");

      // GNU tar writes the first of README.md and hard.md as the file and the other as a hardlink, in readdir order.
      const paths = result.files.map((f) => f.path);
      const twin = paths.filter((p) => p === "README.md" || p === "hard.md");
      expect(twin).toHaveLength(1);
      expect(paths.slice().sort()).toEqual([...twin, "big.txt", LONG_PATH, "logo.png", "notes/my file #1.md", "src/index.ts"].sort());
      expect(result.skipped.map((s) => s.reason).sort()).toEqual(["hardlink", "symlink"]);

      const logo = result.files.find((f) => f.path === "logo.png");
      expect(logo?.bytes).toBeNull();
      expect(logo?.size).toBe(BINARY.byteLength);

      for (const rel of [...twin, "src/index.ts", "notes/my file #1.md", "big.txt", LONG_PATH]) {
        const expected = new Uint8Array(readFileSync(join(top, rel)));
        expect(Array.from(mustRead(result.files.find((f) => f.path === rel)))).toEqual(Array.from(expected));
      }
    });
  }

  it("skips a file over the per-file cap, and fails when the file or byte cap is passed", async () => {
    const { gz } = buildArchive("gnu");
    const skip = await fetchPrivateRepo({
      owner: "octo",
      repo: "hello",
      sha: SHA,
      fetch: archiveFake(gz).fetch,
      limits: { maxFileBytes: 1024 },
    });
    expect(skip.skipped).toEqual(expect.arrayContaining([{ path: "big.txt", reason: "over 1024 bytes" }]));
    expect(skip.files.map((f) => f.path)).not.toContain("big.txt");

    const files = await caught(
      fetchPrivateRepo({ owner: "octo", repo: "hello", sha: SHA, fetch: archiveFake(gz).fetch, limits: { maxFiles: 3 } }),
    );
    expect(files.code).toBe("too_large");
    const bytes = await caught(
      fetchPrivateRepo({ owner: "octo", repo: "hello", sha: SHA, fetch: archiveFake(gz).fetch, limits: { maxTotalBytes: 100 } }),
    );
    expect(bytes.code).toBe("too_large");
  });

  it("fails with upstream on a truncated gzip stream, never a partial result", async () => {
    const { gz } = buildArchive("gnu");
    const cut = gz.slice(0, Math.floor(gz.length / 2));
    const err = await caught(fetchPrivateRepo({ owner: "octo", repo: "hello", sha: SHA, fetch: archiveFake(cut).fetch }));
    expect(err.code).toBe("upstream");
  });

  it("fails with network when the body stream is cut off mid-way", async () => {
    const { gz } = buildArchive("gnu");
    const half = gz.slice(0, Math.floor(gz.length / 2));
    const fetch = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(half);
            controller.error(new TypeError("connection reset"));
          },
        }),
        { status: 200 },
      );
    const err = await caught(fetchPrivateRepo({ owner: "octo", repo: "hello", sha: SHA, fetch }));
    expect(err.code).toBe("network");
  });

  it("maps each archive HTTP error", async () => {
    const cases: [number, string][] = [
      [401, "signed_out"],
      [403, "forbidden"],
      [404, "not_found"],
      [413, "too_large"],
      [500, "upstream"],
      [502, "upstream"],
    ];
    for (const [status, code] of cases) {
      const fetch = async (): Promise<Response> =>
        new Response(JSON.stringify({ error: { code: "x", message: `status ${status}` } }), {
          status,
          headers: { "content-type": "application/json" },
        });
      const err = await caught(fetchPrivateRepo({ owner: "octo", repo: "hello", sha: SHA, fetch }));
      expect(err.code, `status ${status}`).toBe(code);
      expect(err.message).toBe(`status ${status}`);
    }
  });

  it("rejects a malformed sha before any request", async () => {
    const { fetch, calls } = archiveFake(new Uint8Array());
    const err = await caught(fetchPrivateRepo({ owner: "octo", repo: "hello", sha: "main", fetch }));
    expect(err.code).toBe("bad_request");
    expect(calls).toHaveLength(0);
  });

  it("stops when the signal is already aborted", async () => {
    const { gz } = buildArchive("gnu");
    const { fetch } = archiveFake(gz);
    const err = await caught(
      fetchPrivateRepo({ owner: "octo", repo: "hello", sha: SHA, fetch, signal: AbortSignal.abort() }),
    );
    expect(err.code).toBe("aborted");
  });
});

describe("limit types", () => {
  it("accepts a partial limits override as SourceLimits", () => {
    const override: Partial<SourceLimits> = { maxFiles: 5 };
    expect(override.maxFiles).toBe(5);
  });
});
