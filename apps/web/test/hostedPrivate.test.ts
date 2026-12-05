import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/apiError";
import { privateOwnerOf, recordPrivateOwner, startIndexRun } from "../src/indexClient";
import {
  authMe,
  expiryMs,
  hostedApi,
  IndexRequestError,
  NO_ACCESS,
  OTHER_ACCOUNT,
  parseProjectId,
  privateBase,
  privateRepos,
  projectIdOf,
  readPrivateLatest,
  readStatus,
  recentIndexes,
  requestIndex,
  SIGN_IN_PRIVATE,
  signInUrl,
  signOut,
} from "../src/hostedApi";
import { listSavedIndexes } from "../src/indexStore";
import { makeStaticApi } from "../src/staticApi";
import { doneFor, FakeWorker, PROJECT_JSON, resetFakes, seedIndex, SHA, useFakeWorkers } from "./indexFakes";

beforeEach(() => useFakeWorkers());

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await resetFakes();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A route answers a request it knows, and returns undefined for the rest. */
type Route = (url: string, init?: RequestInit) => Response | undefined;

/** A fetch mock that tries each route in order; an unknown request is a 404. */
function serve(...routes: Route[]) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    for (const route of routes) {
      const res = route(url, init);
      if (res) return res;
    }
    return new Response("nope", { status: 404 });
  });
}

/** The signed-in state: a login, or signed out. */
const me =
  (login?: string): Route =>
  (url) =>
    url === "/api/auth/me" ? json(login ? { enabled: true, signedIn: true, login } : { enabled: true, signedIn: false }) : undefined;

/** GET /api/private/grant: access until `expiresAt`, or the status given. */
const grant =
  (expiresAt = "2099-01-01T00:00:00Z", status = 200): Route =>
  (url) =>
    url.startsWith("/api/private/grant") ? (status === 200 ? json({ expiresAt }) : new Response("", { status })) : undefined;

describe("private project ids", () => {
  it("round-trips a private id with ghp~ and a public one with gh~", () => {
    const ref = { owner: "my-org", repo: "socket.io", sha: SHA };
    const priv = projectIdOf({ ...ref, private: true });
    expect(priv).toBe(`ghp~my-org~socket.io~${SHA}`);
    expect(parseProjectId(priv)).toEqual({ ...ref, private: true });
    const pub = projectIdOf({ ...ref, private: false });
    expect(pub).toBe(`gh~my-org~socket.io~${SHA}`);
    expect(parseProjectId(pub)).toEqual({ ...ref, private: false });
  });

  it("refuses malformed private ids", () => {
    expect(parseProjectId("ghp~o~r")).toBeUndefined();
    expect(parseProjectId(`ghp~Owner~r~${SHA}`)).toBeUndefined();
    expect(parseProjectId(`ghp~o~r~${"A".repeat(40)}`)).toBeUndefined();
    expect(parseProjectId(`ghx~o~r~${SHA}`)).toBeUndefined();
    expect(parseProjectId(`ghp~o~r~${SHA}~x`)).toBeUndefined();
  });

  it("reads the expiry of a grant as seconds, milliseconds or an ISO time", () => {
    expect(expiryMs(1_800_000_000)).toBe(1_800_000_000_000);
    expect(expiryMs(1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(expiryMs("2026-11-11T00:00:00Z")).toBe(Date.parse("2026-11-11T00:00:00Z"));
    expect(expiryMs("not a time")).toBeUndefined();
    expect(expiryMs(undefined)).toBeUndefined();
  });

  it("opens a private commit's saved base once the signed-in account is confirmed and is the one that saved it", async () => {
    const id = await seedIndex({ owner: "o", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), grant());
    vi.stubGlobal("fetch", fetchMock);
    expect(await privateBase({ owner: "o", repo: "r", sha: SHA, private: true })).toBe(`saved:${id}/`);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/private/grant"))).toHaveLength(1);
  });
});

describe("private grant", () => {
  it("is cached until five minutes before it expires, then checked again", async () => {
    const now = Date.parse("2026-11-11T00:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const id = await seedIndex({ owner: "cache-o", repo: "cache-r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), grant(new Date(now + 3_600_000).toISOString()));
    vi.stubGlobal("fetch", fetchMock);
    const ref = { owner: "cache-o", repo: "cache-r", sha: SHA, private: true };
    const grants = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/private/grant")).length;
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(grants()).toBe(1);
    vi.spyOn(Date, "now").mockReturnValue(now + 3_000_000);
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(grants()).toBe(1);
    vi.spyOn(Date, "now").mockReturnValue(now + 3_400_000);
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(grants()).toBe(2);
  });

  it("sends the grant request with the cookie and maps 401 to the sign-in message", async () => {
    const fetchMock = serve(me("octo"), grant("2099-01-01T00:00:00Z", 401));
    vi.stubGlobal("fetch", fetchMock);
    const err = await privateBase({ owner: "grant-401", repo: "r", sha: SHA, private: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, message: "Sign in with GitHub to view this private repository" });
    expect(err).toMatchObject({ message: SIGN_IN_PRIVATE });
    const grantCall = fetchMock.mock.calls.find(([u]) => String(u).startsWith("/api/private/grant"));
    expect(grantCall?.[1]).toMatchObject({ credentials: "same-origin" });
  });

  it("maps 404 to the no-access message", async () => {
    vi.stubGlobal("fetch", serve(me("octo"), grant("2099-01-01T00:00:00Z", 404)));
    const err = await privateBase({ owner: "no-access", repo: "r", sha: SHA, private: true }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 404, message: "You don't have access to this repository" });
    expect(err).toMatchObject({ message: NO_ACCESS });
  });

  it("asks for no grant at all when nobody is signed in", async () => {
    const fetchMock = serve(me());
    vi.stubGlobal("fetch", fetchMock);
    const err = await privateBase({ owner: "signed-out", repo: "r", sha: SHA, private: true }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, message: SIGN_IN_PRIVATE });
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/api/private/grant"))).toBe(false);
  });
});

describe("private reads", () => {
  it("reads a private project's source through /api/private/source, never raw.githubusercontent.com", async () => {
    const id = await seedIndex({ owner: "src-owner", repo: "src-repo", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), grant(), (url) => (url.startsWith("/api/private/source?") ? new Response("one\ntwo\nthree", { status: 200 }) : undefined));
    vi.stubGlobal("fetch", fetchMock);
    const slice = await hostedApi.source(id, "src/my dir/a#b.ts", 2, 2, 0);
    expect(slice.lines).toEqual(["two"]);
    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.startsWith("https://raw.githubusercontent.com/"))).toBe(false);
    const source = new URL(urls.find((u) => u.startsWith("/api/private/source?")) ?? "", "https://arch.test");
    expect(source.searchParams.get("repo")).toBe("src-owner/src-repo");
    expect(source.searchParams.get("sha")).toBe(SHA);
    expect(source.searchParams.get("path")).toBe("src/my dir/a#b.ts");
  });

  it("refuses a signed-out visitor the private index and does not list it", async () => {
    const id = await seedIndex({ owner: "o", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    vi.stubGlobal("fetch", serve(me()));
    await expect(hostedApi.project(id)).rejects.toMatchObject({ status: 401, message: SIGN_IN_PRIVATE });
    expect(await recentIndexes()).toEqual([]);
    await expect(readPrivateLatest("o", "r")).rejects.toMatchObject({ status: 401 });
  });

  it("refuses another signed-in account the private index, and does not list it", async () => {
    const id = await seedIndex({ owner: "o", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    vi.stubGlobal("fetch", serve(me("mallory"), grant()));
    await expect(hostedApi.project(id)).rejects.toMatchObject({ status: 403, message: OTHER_ACCOUNT });
    expect(await recentIndexes()).toEqual([]);
    expect(await readPrivateLatest("o", "r")).toBeUndefined();
  });

  it("lists the saved private index, and its newest commit, to the account that saved it", async () => {
    const id = await seedIndex({ owner: "o", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    vi.stubGlobal("fetch", serve(me("octo")));
    expect(await recentIndexes()).toEqual([expect.objectContaining({ repo: "o/r", sha: SHA, private: true })]);
    expect(await readPrivateLatest("o", "r")).toMatchObject({ sha: SHA });
  });

  it("reads a private run's status for the signed-in account only", async () => {
    startIndexRun({ owner: "o", repo: "r", ref: SHA, private: true, account: "octo" });
    const [worker] = FakeWorker.made;
    worker?.send({ type: "progress", id: worker.request.id, phase: "fetch" });
    const priv = { owner: "o", repo: "r", sha: SHA, private: true };
    vi.stubGlobal("fetch", serve(me()));
    expect(await readStatus(priv)).toBeUndefined();
    vi.stubGlobal("fetch", serve(me("octo")));
    expect(await readStatus(priv)).toMatchObject({ state: "running", phase: "fetch" });
  });
});

describe("index requests for private repositories", () => {
  it("indexes a private repository as the signed-in account, and returns a private reply", async () => {
    vi.stubGlobal("fetch", serve(me("octo")));
    const reply = requestIndex("pv/repo", SHA, { private: true });
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    const [worker] = FakeWorker.made;
    expect(worker?.request).toMatchObject({ owner: "pv", repo: "repo", sha: SHA, private: true });
    if (worker) doneFor(worker, { sha: SHA, private: true });
    await expect(reply).resolves.toMatchObject({ state: "done", visibility: "private", sha: SHA });
    expect(privateOwnerOf(projectIdOf({ owner: "pv", repo: "repo", sha: SHA, private: true }))).toBe("octo");
    expect(await readPrivateLatest("pv", "repo")).toMatchObject({ sha: SHA });
  });

  it("refuses a private index request from a signed-out visitor with 401 and the auth code", async () => {
    vi.stubGlobal("fetch", serve(me()));
    const err = await requestIndex("o/r", SHA, { private: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IndexRequestError);
    expect(err).toMatchObject({ status: 401, code: "auth_required" });
    expect(FakeWorker.made).toHaveLength(0);
  });
});

describe("auth client", () => {
  it("reads the signed-in state", async () => {
    const fetchMock = vi.fn(async () =>
      json({ enabled: true, signedIn: true, login: "octo", avatarUrl: "https://avatars.test/1", installUrl: "https://github.com/apps/s/installations/new" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await authMe()).toEqual({
      enabled: true,
      signedIn: true,
      login: "octo",
      avatarUrl: "https://avatars.test/1",
      installUrl: "https://github.com/apps/s/installations/new",
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/auth/me");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "same-origin" });
  });

  it("treats a failed request as sign-in off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    expect(await authMe()).toEqual({ enabled: false, signedIn: false });
  });

  it("treats a non-200 answer as sign-in off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ enabled: true, signedIn: true }, 500)));
    expect(await authMe()).toEqual({ enabled: false, signedIn: false });
  });

  it("posts the sign-out and throws when the server refuses it", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(signOut()).resolves.toBeUndefined();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/auth/logout");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST", credentials: "same-origin" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 403 })));
    await expect(signOut()).rejects.toMatchObject({ status: 403 });
  });

  it("removes the saved private indexes on sign-out, even when the server refuses the sign-out", async () => {
    const pub = await seedIndex({ owner: "o", repo: "pub", sha: SHA });
    const priv = await seedIndex({ owner: "o", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(priv, "octo");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 403 })));
    await expect(signOut()).rejects.toMatchObject({ status: 403 });
    expect(await listSavedIndexes()).toEqual([expect.objectContaining({ id: pub })]);
    expect(privateOwnerOf(priv)).toBeUndefined();
  });

  it("lists the repositories and drops entries that do not parse", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          repos: [
            { repo: "o/private-one", private: true, defaultBranch: "main" },
            { repo: "o/public-one", private: false },
            { repo: "bad", private: true },
          ],
          installUrl: "https://github.com/apps/s/installations/new",
        }),
      ),
    );
    const list = await privateRepos();
    expect(list.repos).toEqual([
      { repo: "o/private-one", private: true, defaultBranch: "main" },
      { repo: "o/public-one", private: false },
    ]);
    expect(list.installUrl).toBe("https://github.com/apps/s/installations/new");
  });

  it("builds the sign-in link with the return hash encoded", () => {
    expect(signInUrl("#/gh/o/r")).toBe("/api/auth/login?return=%23%2Fgh%2Fo%2Fr");
  });
});

describe("async base in makeStaticApi", () => {
  const bases: Record<string, string> = { a: "https://async.test/a/", b: "https://async.test/b/" };
  const graph = { snapshot: "s", nodes: [{ id: "n1", kind: "k", facet: "f", attrs: {} }], edges: [], incoming: {} };

  it("loads files from the resolved base and caches the graph per base", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      for (const [id, base] of Object.entries(bases)) {
        if (url === `${base}project.json`) return json({ ...PROJECT_JSON, project: { ...PROJECT_JSON.project, name: id } });
        if (url === `${base}graph.json`) return json(graph);
      }
      return new Response("nope", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = makeStaticApi(async (id) => {
      await Promise.resolve();
      return bases[id] ?? "https://async.test/none/";
    });
    expect((await api.project("a")).name).toBe("a");
    expect((await api.project("b")).name).toBe("b");
    expect((await api.node("a", "n1")).node.id).toBe("n1");
    expect((await api.node("a", "n1")).node.id).toBe("n1");
    expect(fetchMock.mock.calls.filter(([u]) => u === `${bases.a}graph.json`)).toHaveLength(1);
  });

  it("turns a rejected base into a rejected read", async () => {
    const api = makeStaticApi(async () => {
      throw new ApiError(401, "sign in");
    });
    await expect(api.project("anything")).rejects.toMatchObject({ status: 401 });
  });
});
