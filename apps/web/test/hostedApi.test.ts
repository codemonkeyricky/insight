import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/apiError";
import { startIndexRun } from "../src/indexClient";
import { hostedApi, hostedBaseFor, parseProjectId, projectIdOf, rawSourceUrl, readStatus, recentIndexes, requestIndex, IndexRequestError, type HostedRef } from "../src/hostedApi";
import { doneFor, errorFor, FakeWorker, resetFakes, seedIndex, SHA, SHA2, useFakeWorkers } from "./indexFakes";

const ROOT = "https://storage.test/";

beforeEach(() => useFakeWorkers());

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetFakes();
});

describe("hosted project ids", () => {
  it("round-trips dotted and hyphenated names", () => {
    const refs: HostedRef[] = [
      { owner: "codemonkeyricky", repo: "insight", sha: SHA },
      { owner: "my-org", repo: "socket.io", sha: SHA2 },
      { owner: "a", repo: "node-red.js_v2", sha: SHA },
    ];
    for (const ref of refs) {
      const id = projectIdOf(ref);
      expect(id).toBe(`gh~${ref.owner}~${ref.repo}~${ref.sha}`);
      expect(parseProjectId(id)).toEqual({ ...ref, private: false });
    }
  });

  it("refuses ids that are not a hosted commit", () => {
    expect(parseProjectId("gh~o~r")).toBeUndefined();
    expect(parseProjectId(`gh~o~r~${SHA}~x`)).toBeUndefined();
    expect(parseProjectId(`hub~o~r~${SHA}`)).toBeUndefined();
    expect(parseProjectId(`gh~o~r~${"A".repeat(40)}`)).toBeUndefined();
    expect(parseProjectId(`gh~o~r~abc`)).toBeUndefined();
    expect(parseProjectId(`gh~Owner~r~${SHA}`)).toBeUndefined();
    expect(parseProjectId(`gh~o~..~${SHA}`)).toBeUndefined();
    expect(parseProjectId(`gh~-o~r~${SHA}`)).toBeUndefined();
  });

  it("names a kept commit's files under its saved base, not under the storage root", async () => {
    const id = await seedIndex({ owner: "codemonkeyricky", repo: "insight", sha: SHA });
    const base = await hostedBaseFor(ROOT)(id);
    expect(base).toBe(`saved:${id}/`);
    expect(base.startsWith(ROOT)).toBe(false);
  });

  it("baseFor refuses an id that is not hosted", () => {
    expect(() => hostedBaseFor(ROOT)("demo-id")).toThrow(ApiError);
  });
});

describe("raw source urls", () => {
  it("encodes each path segment, so spaces and # survive", () => {
    const ref = { owner: "o", repo: "r", sha: SHA };
    expect(rawSourceUrl(ref, "src/my dir/a#b.ts")).toBe(`https://raw.githubusercontent.com/o/r/${SHA}/src/my%20dir/a%23b.ts`);
    expect(rawSourceUrl(ref, "README.md")).toBe(`https://raw.githubusercontent.com/o/r/${SHA}/README.md`);
  });
});

describe("hostedApi reads", () => {
  it("reads a source file from GitHub once, encodes its path, and never fetches the storage root", async () => {
    const id = await seedIndex({ owner: "src", repo: "fetch", sha: SHA });
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `https://raw.githubusercontent.com/src/fetch/${SHA}/src/my%20dir/a%23b.ts`) return new Response("one\ntwo\nthree", { status: 200 });
      return new Response("nope", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = await hostedApi.source(id, "src/my dir/a#b.ts", 2, 2, 0);
    expect(first.lines).toEqual(["two"]);
    await hostedApi.source(id, "src/my dir/a#b.ts", 1, 1, 0);
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([`https://raw.githubusercontent.com/src/fetch/${SHA}/src/my%20dir/a%23b.ts`]);
  });

  it("answers a file GitHub does not have with 404", async () => {
    const id = await seedIndex({ owner: "src", repo: "missing", sha: SHA });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    await expect(hostedApi.source(id, "gone.ts", 1, 1)).rejects.toMatchObject({ status: 404 });
  });

  it("refuses writes with 405 and a hosted message", async () => {
    await expect(hostedApi.reindex("gh~o~r~" + SHA)).rejects.toMatchObject({ status: 405 });
  });

  it("indexes a commit that was never indexed here when its project is opened", async () => {
    const id = projectIdOf({ owner: "octo", repo: "fresh", sha: SHA });
    const opening = hostedBaseFor("")(id);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    const [worker] = FakeWorker.made;
    expect(worker?.request).toMatchObject({ owner: "octo", repo: "fresh", ref: SHA, private: false });
    if (worker) doneFor(worker, { sha: SHA });
    expect(await opening).toBe(`saved:${id}/`);
    expect((await hostedApi.project(id)).name).toBe("octo/fresh");
  });
});

describe("run status through the api", () => {
  it("answers undefined for a commit with no run here and no saved index", async () => {
    expect(await readStatus({ owner: "octo", repo: "repo", sha: SHA })).toBeUndefined();
  });

  it("reports a run started in this tab, with its latest phase", async () => {
    startIndexRun({ owner: "octo", repo: "repo", ref: SHA });
    const [worker] = FakeWorker.made;
    worker?.send({ type: "progress", id: worker.request.id, phase: "scan", done: 2, total: 5 });
    expect(await readStatus({ owner: "octo", repo: "repo", sha: SHA })).toEqual({ repo: "octo/repo", sha: SHA, state: "running", phase: "scan", done: 2, total: 5 });
  });

  it("reports a kept commit as done", async () => {
    await seedIndex({ owner: "octo", repo: "repo", sha: SHA });
    expect(await readStatus({ owner: "octo", repo: "repo", sha: SHA })).toEqual({ repo: "octo/repo", sha: SHA, state: "done" });
  });
});

describe("recent indexes and index requests", () => {
  it("lists the saved public indexes", async () => {
    await seedIndex({ owner: "codemonkeyricky", repo: "insight", sha: SHA });
    await seedIndex({ owner: "o", repo: "r", sha: SHA2 });
    const list = await recentIndexes(ROOT);
    expect(list).toHaveLength(2);
    expect(list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: "codemonkeyricky/insight", sha: SHA, nodes: 10, files: 1, private: false }),
        expect.objectContaining({ repo: "o/r", sha: SHA2, nodes: 10, files: 1, private: false }),
      ]),
    );
  });

  it("answers an empty list when the saved store cannot be opened", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await resetFakes();
    expect(await recentIndexes()).toEqual([]);
  });

  it("runs an index request in the browser and returns the reply", async () => {
    const reply = requestIndex("octo/repo", SHA);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    const [worker] = FakeWorker.made;
    expect(worker?.request).toMatchObject({ owner: "octo", repo: "repo", ref: SHA });
    if (worker) doneFor(worker, { sha: SHA });
    await expect(reply).resolves.toMatchObject({ state: "done", repo: "octo/repo", sha: SHA, upToDate: false, visibility: "public" });
  });

  it("throws the worker's code, status and message on a repository that is too large", async () => {
    const failed = requestIndex("octo/repo").catch((e: unknown) => e);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    if (FakeWorker.made[0]) errorFor(FakeWorker.made[0], "too_large", "too big");
    const err = await failed;
    expect(err).toBeInstanceOf(IndexRequestError);
    expect(err).toMatchObject({ status: 413, code: "too_large", message: "too big" });
  });

  it("reports a worker that crashes as a failed index request", async () => {
    const failed = requestIndex("octo/repo").catch((e: unknown) => e);
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    FakeWorker.made[0]?.crash();
    await expect(failed).resolves.toMatchObject({ code: "worker_failed" });
  });

  it("adds a public repository and returns its gh~ project", async () => {
    const added = hostedApi.add({ url: "octo/repo", allowBuildTools: false });
    await vi.waitFor(() => expect(FakeWorker.made).toHaveLength(1));
    if (FakeWorker.made[0]) doneFor(FakeWorker.made[0], { sha: SHA });
    const project = await added;
    expect(project.id).toBe(`gh~octo~repo~${SHA}`);
  });
});
