import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { handleArchive, type ArchiveDeps } from "../src/archive.js";
import { handleSource, type PrivateDeps } from "../src/private.js";
import { sealValue, SESSION_COOKIE, type FetchLike } from "../src/index.js";
import { sendWebResponse } from "../src/vercel-node.js";
import { AUTH_ENV, fakeApp, SESSION_KEY, type AppRepo } from "./app-helpers.js";
import { FIXTURE, makeTarball, NOW, SHA } from "./helpers.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "hosted-archive-"));
const ORIGIN = "https://insight.test";
const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
  rmSync(SCRATCH, { recursive: true, force: true });
});

const REPOS: Record<string, AppRepo> = {
  "acme/secret": { private: true, readers: ["alice"], files: { "src/a.ts": "export const a = 1;\n" } },
  "acme/huge": { private: true, readers: ["alice"], size: 400_000 },
};

function sessionFor(login: string, id: number): string {
  return `${SESSION_COOKIE}=${sealValue({ t: `tok-${login}`, id, login, av: "x", e: NOW + 3_600_000, r: `ref-${login}`, re: NOW + 86_400_000 }, SESSION_KEY)}`;
}
const ALICE = sessionFor("alice", 1);
const BOB = sessionFor("bob", 2);

function archiveReq(query: string, cookie?: string): Request {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  return new Request(`${ORIGIN}/api/private/archive?${query}`, { method: "GET", headers });
}

function sourceReq(query: string, cookie?: string): Request {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  return new Request(`${ORIGIN}/api/private/source?${query}`, { method: "GET", headers });
}

interface Sent {
  url: string;
  auth?: string;
}

interface Options {
  maxBytes?: number;
  env?: Record<string, string>;
  /** Status GitHub answers for the tarball (after the access probe). Default: the redirect. */
  tarballStatus?: number;
  /** Where the tarball redirect points. Default: codeload.github.com. */
  redirectTo?: string;
  /** Refs whose commit lookup GitHub answers 404 for. */
  missingRefs?: string[];
  /** Status GitHub answers for every commit lookup (the resolve mode). */
  commitStatus?: number;
}

/** The archive deps over a fake GitHub: the tarball API answers with a redirect to a signed codeload URL. */
async function harness(opts: Options = {}): Promise<{ deps: ArchiveDeps; sent: Sent[]; tarball: Uint8Array }> {
  const tarball = await makeTarball(FIXTURE);
  const base = fakeApp(REPOS, tarball);
  const sent: Sent[] = [];
  const fetchFn: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = init?.headers as Record<string, string> | undefined;
    sent.push({ url, auth: headers?.Authorization });
    if (/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/commits\//.test(url)) {
      if (opts.commitStatus !== undefined) return new Response("upstream trouble", { status: opts.commitStatus });
      const ref = decodeURIComponent(url.slice(url.indexOf("/commits/") + "/commits/".length));
      if (opts.missingRefs?.includes(ref)) return Response.json({ message: "Not Found" }, { status: 404 });
    }
    const tb = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/tarball\/([0-9a-f]{40})$/.exec(url);
    if (tb) {
      const probe = await base.fetch(`https://api.github.com/repos/${tb[1]}/${tb[2]}`, init);
      if (!probe.ok) return new Response("not found", { status: 404 });
      if (opts.tarballStatus !== undefined) return new Response("upstream trouble", { status: opts.tarballStatus });
      const location = opts.redirectTo ?? `https://codeload.github.com/${tb[1]}/${tb[2]}/legacy.tar.gz/${tb[3]}?sig=signed`;
      return new Response(null, { status: 302, headers: { location } });
    }
    if (url.startsWith("https://codeload.github.com/")) {
      return new Response(tarball, { status: 200, headers: { "content-type": "application/x-gzip" } });
    }
    return base.fetch(input, init);
  };
  const deps: ArchiveDeps = {
    env: { ...(opts.env ?? AUTH_ENV) },
    fetch: fetchFn,
    now: () => NOW,
    maxBytes: opts.maxBytes,
  };
  return { deps, sent, tarball };
}

/** Every header value and the body text of a response, for the token-leak check. */
async function exposed(res: Response): Promise<string> {
  const headerText = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");
  const body = res.body === null ? "" : Buffer.from(await res.clone().arrayBuffer()).toString("latin1");
  return `${headerText}\n${body}`;
}

const OK_QUERY = `owner=acme&repo=secret&sha=${SHA}`;

describe("GET /api/private/archive", () => {
  it("streams the tarball bytes with gzip and no-store headers", async () => {
    const h = await harness();
    const res = await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(bytes).equals(Buffer.from(h.tarball))).toBe(true);
  });

  it("sends the token only to api.github.com, and fetches the signed redirect without it", async () => {
    const h = await harness();
    await (await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps)).arrayBuffer();
    const api = h.sent.find((s) => s.url.includes("/tarball/"));
    expect(api?.url).toBe(`https://api.github.com/repos/acme/secret/tarball/${SHA}`);
    expect(api?.auth).toBe("Bearer tok-alice");
    const signed = h.sent.find((s) => s.url.startsWith("https://codeload.github.com/"));
    expect(signed).toBeDefined();
    expect(signed?.auth).toBeUndefined();
  });

  it("refuses a redirect to a host that is not a GitHub download host, with no request to it", async () => {
    const h = await harness({ redirectTo: "https://evil.example/archive.tar.gz" });
    const res = await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps);
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("upstream_error");
    expect(h.sent.some((s) => s.url.includes("evil.example"))).toBe(false);
  });

  it("refuses a plain-http redirect, with no request to it", async () => {
    const h = await harness({ redirectTo: "http://codeload.github.com/x.tar.gz" });
    const res = await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps);
    expect(res.status).toBe(502);
    expect(h.sent.some((s) => s.url.startsWith("http://"))).toBe(false);
  });

  it("answers the same error as /api/private/source when signed out", async () => {
    const h = await harness();
    const archive = await handleArchive(archiveReq(OK_QUERY), h.deps);
    const source = await handleSource(sourceReq(`repo=acme/secret&sha=${SHA}&path=src/a.ts`), privateDeps(h.deps));
    expect(archive.status).toBe(401);
    expect(archive.status).toBe(source.status);
    expect(await archive.json()).toEqual(await source.json());
  });

  it("answers the same error as /api/private/source for a user without access", async () => {
    const h = await harness();
    const archive = await handleArchive(archiveReq(OK_QUERY, BOB), h.deps);
    const source = await handleSource(sourceReq(`repo=acme/secret&sha=${SHA}&path=src/a.ts`, BOB), privateDeps(h.deps));
    expect(archive.status).toBe(404);
    expect(archive.status).toBe(source.status);
    expect((await archive.json()).error.code).toBe((await source.json()).error.code);
  });

  it("answers 404 when sign-in is not configured", async () => {
    const h = await harness({ env: {} });
    const res = await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps);
    expect(res.status).toBe(404);
  });

  it("rejects a sha that is not exactly 40 lowercase hex characters with 400", async () => {
    const h = await harness();
    for (const sha of ["main", SHA.slice(0, 39), `${SHA}0`, SHA.toUpperCase(), ""]) {
      const res = await handleArchive(archiveReq(`owner=acme&repo=secret&sha=${sha}`, ALICE), h.deps);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("bad_request");
    }
    expect(h.sent).toHaveLength(0);
  });

  it("rejects a repo that names a ref, or a malformed owner, with 400 before any GitHub call", async () => {
    const h = await harness();
    expect((await handleArchive(archiveReq(`owner=acme&repo=secret/tree/main&sha=${SHA}`, ALICE), h.deps)).status).toBe(400);
    expect((await handleArchive(archiveReq(`owner=&repo=secret&sha=${SHA}`, ALICE), h.deps)).status).toBe(400);
    expect((await handleArchive(archiveReq(`owner=a/b&repo=secret&sha=${SHA}`, ALICE), h.deps)).status).toBe(400);
    expect(h.sent).toHaveLength(0);
  });

  it("answers 413 too_large up front when GitHub's repo size is over the hosted cap, with no tarball request", async () => {
    const h = await harness();
    const res = await handleArchive(archiveReq(`owner=acme&repo=huge&sha=${SHA}`, ALICE), h.deps);
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("too_large");
    expect(h.sent.some((s) => s.url.includes("/tarball/"))).toBe(false);
  });

  it("uses MAX_REPO_KB for the size cap, as the indexer does", async () => {
    const h = await harness({ env: { ...AUTH_ENV, MAX_REPO_KB: "10" } });
    const res = await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps);
    expect(res.status).toBe(413);
  });

  it("maps a GitHub 404 on the tarball to 404 not_found, and other failures to 502 upstream_error", async () => {
    const missing = await harness({ tarballStatus: 404 });
    const notFound = await handleArchive(archiveReq(OK_QUERY, ALICE), missing.deps);
    expect(notFound.status).toBe(404);
    expect((await notFound.json()).error.code).toBe("not_found");

    const broken = await harness({ tarballStatus: 500 });
    const upstream = await handleArchive(archiveReq(OK_QUERY, ALICE), broken.deps);
    expect(upstream.status).toBe(502);
    expect((await upstream.json()).error.code).toBe("upstream_error");
  });

  it("errors the stream when the compressed bytes pass the cap", async () => {
    const h = await harness({ maxBytes: 10 });
    const res = await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps);
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow(/over 10 bytes/);
  });

  it("delivers the whole archive when it is exactly at the cap", async () => {
    const probe = await harness();
    const h = await harness({ maxBytes: probe.tarball.byteLength });
    const res = await handleArchive(archiveReq(OK_QUERY, ALICE), h.deps);
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(h.tarball))).toBe(true);
  });

  it("never shows the session token in a response header or body", async () => {
    const cases: Promise<Response>[] = [];
    const ok = await harness();
    cases.push(handleArchive(archiveReq(OK_QUERY, ALICE), ok.deps));
    const bad = await harness({ tarballStatus: 500 });
    cases.push(handleArchive(archiveReq(OK_QUERY, ALICE), bad.deps));
    const badSha = await harness();
    cases.push(handleArchive(archiveReq("owner=acme&repo=secret&sha=nope", ALICE), badSha.deps));
    const anon = await harness();
    cases.push(handleArchive(archiveReq(OK_QUERY), anon.deps));
    for (const res of await Promise.all(cases)) {
      const text = await exposed(res);
      expect(text).not.toContain("tok-alice");
      expect(text).not.toContain("Bearer");
      expect(text).not.toContain("ref-alice");
    }
  });
});

describe("GET /api/private/archive?resolve=1", () => {
  const resolveReq = (query: string, cookie?: string) => archiveReq(`owner=acme&repo=secret&resolve=1${query}`, cookie);

  it("answers the commit of a branch given, as JSON with no-store, and downloads nothing", async () => {
    const h = await harness();
    const res = await handleArchive(resolveReq("&ref=release-1.2", ALICE), h.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ sha: SHA, ref: "release-1.2" });
    expect(h.sent.some((s) => s.url.includes("/commits/release-1.2"))).toBe(true);
    expect(h.sent.some((s) => s.url.includes("/tarball/") || s.url.startsWith("https://codeload.github.com/"))).toBe(false);
  });

  it("answers the default branch's name and commit when no ref is given", async () => {
    const h = await harness();
    const res = await handleArchive(resolveReq("", ALICE), h.deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sha: SHA, ref: "main" });
    expect(h.sent.some((s) => s.url === "https://api.github.com/repos/acme/secret/commits/main")).toBe(true);
  });

  it("answers 404 not_found for a ref that does not exist", async () => {
    const h = await harness({ missingRefs: ["no-such-branch"] });
    const res = await handleArchive(resolveReq("&ref=no-such-branch", ALICE), h.deps);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
  });

  it("answers 400 bad_request for a ref that is not a valid branch or tag name, with no GitHub call", async () => {
    const h = await harness();
    for (const ref of ["", "..", "a/../b", "a%20b", "x".repeat(201)]) {
      const res = await handleArchive(resolveReq(`&ref=${encodeURIComponent(ref)}`, ALICE), h.deps);
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("bad_request");
    }
    expect(h.sent).toHaveLength(0);
  });

  it("answers the same 404 as the download for a user without access", async () => {
    const h = await harness();
    const res = await handleArchive(resolveReq("&ref=main", BOB), h.deps);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
    expect(h.sent.some((s) => s.url.includes("/commits/"))).toBe(false);
  });

  it("answers 401 auth_required when signed out", async () => {
    const h = await harness();
    const res = await handleArchive(resolveReq("&ref=main"), h.deps);
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("auth_required");
  });

  it("maps a GitHub failure on the lookup to 502 upstream_error", async () => {
    const h = await harness({ commitStatus: 500 });
    const res = await handleArchive(resolveReq("&ref=main", ALICE), h.deps);
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("upstream_error");
  });

  it("sends the token only to api.github.com", async () => {
    const h = await harness();
    await (await handleArchive(resolveReq("", ALICE), h.deps)).arrayBuffer();
    const withToken = h.sent.filter((s) => s.auth !== undefined);
    expect(withToken.length).toBeGreaterThan(0);
    for (const s of withToken) {
      expect(s.url.startsWith("https://api.github.com/")).toBe(true);
      expect(s.auth).toBe("Bearer tok-alice");
    }
    expect(h.sent.filter((s) => !s.url.startsWith("https://api.github.com/")).every((s) => s.auth === undefined)).toBe(true);
  });
});

/** A node server answering with `handler`; returns its origin. */
async function serve(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

describe("vercel-node streaming", () => {
  it("delivers a streamed body complete, with its headers and both cookies", async () => {
    const chunks = Array.from({ length: 40 }, (_, i) => new Uint8Array(64 * 1024).fill(i + 1));
    const expected = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    const origin = await serve((_req, res) => {
      let next = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (next >= chunks.length) {
            controller.close();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 1));
          controller.enqueue(chunks[next]);
          next += 1;
        },
      });
      const headers = new Headers({ "content-type": "application/gzip", "cache-control": "private, no-store" });
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", "b=2; Path=/");
      void sendWebResponse(res, new Response(body, { status: 200, headers }));
    });
    const res = await fetch(origin);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    const got = Buffer.from(await res.arrayBuffer());
    expect(got.length).toBe(expected.length);
    expect(got.equals(expected)).toBe(true);
  });

  it("cuts the connection when the body errors part-way", async () => {
    const origin = await serve((_req, res) => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new Uint8Array(1024).fill(7));
            return;
          }
          controller.error(new Error("upstream broke"));
        },
      });
      void sendWebResponse(res, new Response(body, { status: 200 }));
    });
    const res = await fetch(origin);
    await expect(res.arrayBuffer()).rejects.toThrow();
  });
});

function privateDeps(deps: ArchiveDeps): PrivateDeps {
  return { env: deps.env, fetch: deps.fetch, now: deps.now };
}
