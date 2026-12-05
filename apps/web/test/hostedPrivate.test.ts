import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/apiError";
import { privateOwnerOf, recordPrivateOwner, startIndexRun } from "../src/indexClient";
import {
  authMe,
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
import { doneFor, FakeWorker, filesJson, PROJECT_JSON, resetFakes, seedIndex, SHA, useFakeWorkers } from "./indexFakes";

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

/** The access probe, GET /api/private/source: answers `status` for every file (200 grants access). */
const probe =
  (status = 200): Route =>
  (url) =>
    url.startsWith("/api/private/source?") ? new Response(status === 200 ? "probe" : "", { status }) : undefined;

/** The access probes a fetch mock was asked for, in order: the path each one names and its init. */
function probesOf(fetchMock: ReturnType<typeof serve>) {
  return fetchMock.mock.calls
    .filter(([u]) => String(u).startsWith("/api/private/source?"))
    .map(([u, init]) => ({ path: new URL(String(u), "https://probe.test").searchParams.get("path"), init: init as RequestInit | undefined }));
}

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

  it("opens a private commit's saved base once the signed-in account is confirmed and is the one that saved it", async () => {
    const id = await seedIndex({ owner: "o", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), probe());
    vi.stubGlobal("fetch", fetchMock);
    expect(await privateBase({ owner: "o", repo: "r", sha: SHA, private: true })).toBe(`saved:${id}/`);
    expect(probesOf(fetchMock)).toHaveLength(1);
  });
});

describe("private access check", () => {
  it("is trusted for an hour, then checked again", async () => {
    const now = Date.parse("2026-11-11T00:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const id = await seedIndex({ owner: "cache-o", repo: "cache-r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), probe());
    vi.stubGlobal("fetch", fetchMock);
    const ref = { owner: "cache-o", repo: "cache-r", sha: SHA, private: true };
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(probesOf(fetchMock)).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(now + 3_540_000);
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(probesOf(fetchMock)).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(now + 3_660_000);
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(probesOf(fetchMock)).toHaveLength(2);
  });

  it("sends the probe with no-store and the cookie, and maps 401 to the sign-in message", async () => {
    const id = await seedIndex({ owner: "grant-401", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), probe(401));
    vi.stubGlobal("fetch", fetchMock);
    const err = await privateBase({ owner: "grant-401", repo: "r", sha: SHA, private: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, message: "Sign in with GitHub to view this private repository" });
    expect(err).toMatchObject({ message: SIGN_IN_PRIVATE });
    const [first] = probesOf(fetchMock);
    expect(first?.init).toMatchObject({ cache: "no-store", credentials: "same-origin" });
  });

  it("maps 404 to the no-access message", async () => {
    const id = await seedIndex({ owner: "no-access", repo: "r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    vi.stubGlobal("fetch", serve(me("octo"), probe(404)));
    const err = await privateBase({ owner: "no-access", repo: "r", sha: SHA, private: true }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 404, message: "You don't have access to this repository" });
    expect(err).toMatchObject({ message: NO_ACCESS });
  });

  it("asks for no probe at all when nobody is signed in", async () => {
    const fetchMock = serve(me());
    vi.stubGlobal("fetch", fetchMock);
    const err = await privateBase({ owner: "signed-out", repo: "r", sha: SHA, private: true }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, message: SIGN_IN_PRIVATE });
    expect(probesOf(fetchMock)).toHaveLength(0);
  });

  it("does not grant on a 502 or any other non-OK answer, and does not cache the failure", async () => {
    const id = await seedIndex({ owner: "fail-o", repo: "fail-r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const ref = { owner: "fail-o", repo: "fail-r", sha: SHA, private: true };
    vi.stubGlobal("fetch", serve(me("octo"), probe(502)));
    const err = await privateBase(ref).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 502 });
    const retry = serve(me("octo"), probe());
    vi.stubGlobal("fetch", retry);
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(probesOf(retry)).toHaveLength(1);
  });

  it("does not cache a 404 either: the next check asks GitHub again", async () => {
    const id = await seedIndex({ owner: "miss-o", repo: "miss-r", sha: SHA, private: true });
    recordPrivateOwner(id, "octo");
    const ref = { owner: "miss-o", repo: "miss-r", sha: SHA, private: true };
    vi.stubGlobal("fetch", serve(me("octo"), probe(404)));
    await expect(privateBase(ref)).rejects.toMatchObject({ status: 404, message: NO_ACCESS });
    const retry = serve(me("octo"), probe());
    vi.stubGlobal("fetch", retry);
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    expect(probesOf(retry)).toHaveLength(1);
  });

  it("probes the first usable file in sorted order, and tries at most two more after a 404", async () => {
    const id = await seedIndex({
      owner: "multi-o",
      repo: "multi-r",
      sha: SHA,
      private: true,
      files: { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("z.ts", "../bad", "b.ts", "a.ts", "c.ts", "/abs.ts") },
    });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), (url) => (url.startsWith("/api/private/source?") && new URL(url, "https://probe.test").searchParams.get("path") === "b.ts" ? new Response("", { status: 200 }) : undefined), probe(404));
    vi.stubGlobal("fetch", fetchMock);
    expect(await privateBase({ owner: "multi-o", repo: "multi-r", sha: SHA, private: true })).toBe(`saved:${id}/`);
    expect(probesOf(fetchMock).map((p) => p.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("denies after three 404s, and never probes a fourth file", async () => {
    const id = await seedIndex({
      owner: "four-o",
      repo: "four-r",
      sha: SHA,
      private: true,
      files: { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("d.ts", "a.ts", "c.ts", "b.ts") },
    });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), probe(404));
    vi.stubGlobal("fetch", fetchMock);
    await expect(privateBase({ owner: "four-o", repo: "four-r", sha: SHA, private: true })).rejects.toMatchObject({ status: 404, message: NO_ACCESS });
    expect(probesOf(fetchMock).map((p) => p.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("denies, without probing, when the index lists no usable path", async () => {
    const id = await seedIndex({
      owner: "none-o",
      repo: "none-r",
      sha: SHA,
      private: true,
      files: { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("../up.ts", "/abs.ts", "a//b.ts", "./c.ts") },
    });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), probe());
    vi.stubGlobal("fetch", fetchMock);
    await expect(privateBase({ owner: "none-o", repo: "none-r", sha: SHA, private: true })).rejects.toMatchObject({ status: 404, message: NO_ACCESS });
    expect(probesOf(fetchMock)).toHaveLength(0);
  });

  it("is forgotten on sign-out, so the next check asks GitHub again", async () => {
    const ref = { owner: "out-o", repo: "out-r", sha: SHA, private: true };
    const id = await seedIndex({ ...ref, private: true });
    recordPrivateOwner(id, "octo");
    vi.stubGlobal("fetch", serve(me("octo"), probe()));
    expect(await privateBase(ref)).toBe(`saved:${id}/`);
    const out = serve(me("octo"), probe(), (url) => (url === "/api/auth/logout" ? new Response(null, { status: 204 }) : undefined));
    vi.stubGlobal("fetch", out);
    await signOut();
    const again = await seedIndex({ ...ref, private: true });
    recordPrivateOwner(again, "octo");
    const fresh = serve(me("octo"), probe());
    vi.stubGlobal("fetch", fresh);
    expect(await privateBase(ref)).toBe(`saved:${again}/`);
    expect(probesOf(fresh)).toHaveLength(1);
  });

  it("checks an index that has just been built in this browser, and keeps it when access is confirmed", async () => {
    const fetchMock = serve(me("octo"), probe());
    vi.stubGlobal("fetch", fetchMock);
    const ref = { owner: "built", repo: "r", sha: SHA, private: true };
    const opened = privateBase(ref);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    const [worker] = FakeWorker.made;
    if (worker) doneFor(worker, { private: true, files: { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("src/new.ts") } });
    const id = projectIdOf({ ...ref, private: true });
    expect(await opened).toBe(`saved:${id}/`);
    expect(probesOf(fetchMock).map((p) => p.path)).toEqual(["src/new.ts"]);
    expect(privateOwnerOf(id)).toBe("octo");
  });

  it("removes a just-built index that the access check refuses", async () => {
    vi.stubGlobal("fetch", serve(me("octo"), probe(404)));
    const ref = { owner: "refused", repo: "r", sha: SHA, private: true };
    const opened = privateBase(ref);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    const [worker] = FakeWorker.made;
    if (worker) doneFor(worker, { private: true, files: { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("src/x.ts") } });
    await expect(opened).rejects.toMatchObject({ status: 404, message: NO_ACCESS });
    const id = projectIdOf({ ...ref, private: true });
    expect(await listSavedIndexes()).toEqual([]);
    expect(privateOwnerOf(id)).toBeUndefined();
  });
});

describe("private reads", () => {
  it("reads a private project's source through /api/private/source, never raw.githubusercontent.com", async () => {
    const id = await seedIndex({ owner: "src-owner", repo: "src-repo", sha: SHA, private: true, files: { "project.json": JSON.stringify(PROJECT_JSON), "files.json": filesJson("src/my dir/a#b.ts") } });
    recordPrivateOwner(id, "octo");
    const fetchMock = serve(me("octo"), (url) => (url.startsWith("/api/private/source?") ? new Response("one\ntwo\nthree", { status: 200 }) : undefined));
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
    vi.stubGlobal("fetch", serve(me("mallory"), probe()));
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
