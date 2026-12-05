import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHostedIndex, NO_ACCESS, readPrivateLatest, readPrivateRefPointer, requestIndex, SIGN_IN_PRIVATE } from "../src/hostedApi";
import { failureOf } from "../src/hostedRepo";
import { doneFor, FakeWorker, resetFakes, SHA, SHA2, useFakeWorkers } from "./indexFakes";

beforeEach(() => useFakeWorkers());

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await resetFakes();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const signedIn = () => json({ enabled: true, signedIn: true, login: "octo" });
const signedOut = () => json({ enabled: true, signedIn: false });

/** The fetch the private runs make: /api/auth/me, and /api/private/archive for the ref resolve (answered by `archive`). */
function fetchWith(archive: (url: URL) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: string) => {
    if (input === "/api/auth/me") return signedIn();
    if (input.startsWith("/api/private/archive?")) return archive(new URL(input, "https://insight.test"));
    return new Response("nope", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function resolveCalls(fetchMock: ReturnType<typeof fetchWith>) {
  return fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/private/archive?"));
}

describe("private runs for a branch, the default branch or a commit", () => {
  it("resolves a private branch first, starts the worker at that commit, and records the branch name", async () => {
    const fetchMock = fetchWith((url) => {
      expect(url.searchParams.get("resolve")).toBe("1");
      expect(url.searchParams.get("ref")).toBe("feature/x");
      return json({ sha: SHA2, ref: "feature/x" });
    });
    const run = await startHostedIndex({ owner: "octo", repo: "secret", ref: "feature/x", private: true });
    expect(FakeWorker.made).toHaveLength(0);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    const worker = FakeWorker.made[0];
    expect(worker?.request).toMatchObject({ owner: "octo", repo: "secret", sha: SHA2, ref: "feature/x", private: true });
    const [call] = resolveCalls(fetchMock);
    expect(call?.[1]).toMatchObject({ cache: "no-store", credentials: "same-origin" });
    if (worker) doneFor(worker, { sha: SHA2, ref: "feature/x", private: true });
    expect(await run.result).toMatchObject({ sha: SHA2, ref: "feature/x", private: true });
    expect(await readPrivateRefPointer("octo", "secret", "feature/x")).toMatchObject({ ref: "feature/x", sha: SHA2 });
  });

  it("resolves the default branch when no ref is given, and records no ref name, as a public run does", async () => {
    const fetchMock = fetchWith((url) => {
      expect(url.searchParams.has("ref")).toBe(false);
      return json({ sha: SHA, ref: "main" });
    });
    const run = await startHostedIndex({ owner: "octo", repo: "secret", private: true });
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    const worker = FakeWorker.made[0];
    expect(worker?.request).toMatchObject({ sha: SHA, private: true });
    expect(worker?.request.ref).toBeUndefined();
    expect(resolveCalls(fetchMock)).toHaveLength(1);
    if (worker) doneFor(worker, { sha: SHA, private: true });
    expect(await run.result).toMatchObject({ sha: SHA, private: true });
    expect(await readPrivateLatest("octo", "secret")).toMatchObject({ sha: SHA });
  });

  it("starts a private run at a full commit SHA with no resolve request", async () => {
    const fetchMock = fetchWith(() => json({ sha: SHA2, ref: "unused" }));
    const run = await startHostedIndex({ owner: "octo", repo: "secret", ref: SHA, private: true });
    expect(FakeWorker.made).toHaveLength(1);
    expect(FakeWorker.made[0]?.request).toMatchObject({ sha: SHA, private: true });
    expect(resolveCalls(fetchMock)).toHaveLength(0);
    const worker = FakeWorker.made[0];
    if (worker) doneFor(worker, { sha: SHA, private: true });
    await run.result;
  });

  it("shows the sign-in message when the resolve answers 401", async () => {
    fetchWith(() => json({ error: { code: "auth_required", message: "sign in" } }, 401));
    const run = await startHostedIndex({ owner: "octo", repo: "secret", ref: "feature/x", private: true });
    const err = await run.result.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "auth_required", message: SIGN_IN_PRIVATE });
    expect(failureOf(err, "octo/secret", "feature/x")).toEqual({ code: "auth_required", text: "octo/secret is private. Sign in with GitHub to index it." });
    expect(FakeWorker.made).toHaveLength(0);
  });

  it("shows the no-access message when the resolve answers 404, and starts no worker", async () => {
    fetchWith(() => json({ error: { code: "not_found", message: "not found" } }, 404));
    await expect(requestIndex("octo/secret", "feature/x", { private: true })).rejects.toMatchObject({ status: 404, message: NO_ACCESS });
    const run = await startHostedIndex({ owner: "octo", repo: "secret", ref: "feature/x", private: true });
    const err = await run.result.catch((e: unknown) => e);
    expect(failureOf(err, "octo/secret", "feature/x")).toEqual({ code: "no_access", text: NO_ACCESS });
    expect(FakeWorker.made).toHaveLength(0);
  });

  it("starts no worker when the run is cancelled while the ref is being resolved", async () => {
    let answer!: (res: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    fetchWith(() => pending);
    const run = await startHostedIndex({ owner: "octo", repo: "secret", ref: "feature/x", private: true });
    run.cancel();
    expect(run.state).toBe("cancelled");
    answer(json({ sha: SHA2, ref: "feature/x" }));
    await expect(run.result).rejects.toMatchObject({ code: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(FakeWorker.made).toHaveLength(0);
  });

  it("resolves a private branch again on a re-index, and does not reuse the old commit", async () => {
    let calls = 0;
    const fetchMock = fetchWith(() => {
      calls += 1;
      return json(calls === 1 ? { sha: SHA, ref: "main" } : { sha: SHA2, ref: "main" });
    });
    const first = await startHostedIndex({ owner: "octo", repo: "secret", ref: "main", private: true });
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    if (FakeWorker.made[0]) doneFor(FakeWorker.made[0], { sha: SHA, ref: "main", private: true });
    await first.result;

    const again = await startHostedIndex({ owner: "octo", repo: "secret", ref: "main", private: true });
    expect(again).not.toBe(first);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(2));
    expect(resolveCalls(fetchMock)).toHaveLength(2);
    expect(FakeWorker.made[1]?.request).toMatchObject({ sha: SHA2, ref: "main", private: true });
    if (FakeWorker.made[1]) doneFor(FakeWorker.made[1], { sha: SHA2, ref: "main", private: true });
    expect(await again.result).toMatchObject({ sha: SHA2, ref: "main" });
  });

  it("answers the sign-in error without any resolve when signed out", async () => {
    const fetchMock = vi.fn(async (input: string) => (input === "/api/auth/me" ? signedOut() : new Response("nope", { status: 404 })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(startHostedIndex({ owner: "octo", repo: "secret", ref: "main", private: true })).rejects.toMatchObject({ status: 401, message: SIGN_IN_PRIVATE });
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/api/private/archive?"))).toBe(false);
  });
});
