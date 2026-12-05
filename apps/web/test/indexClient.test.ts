import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetPrivateIndexes,
  IndexRunError,
  privateOwnerOf,
  recordPrivateOwner,
  resetIndexClientForTests,
  startIndexRun,
  unsavedIndex,
  WORKER_BOOT_URL,
} from "../src/indexClient";
import { hostedApi, hostedBaseFor } from "../src/hostedApi";
import { listSavedIndexes, readIndexFile, readSavedIndex, resetIndexStoreForTests } from "../src/indexStore";
import { doneFor, errorFor, FakeWorker, resetFakes, seedIndex, SHA, SHA2, useFakeWorkers } from "./indexFakes";

beforeEach(() => useFakeWorkers());

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetFakes();
});

describe("index runs", () => {
  it("saves a public index, and after a reload reads it from IndexedDB without starting a worker", async () => {
    const run = startIndexRun({ owner: "octo", repo: "repo" });
    const [worker] = FakeWorker.made;
    expect(worker?.url).toBe(WORKER_BOOT_URL);
    worker?.send({ type: "progress", id: worker.request.id, phase: "fetch", bytes: 10 });
    expect(run.progress).toEqual({ phase: "fetch", bytes: 10 });
    if (worker) doneFor(worker, { sha: SHA });
    const done = await run.result;
    expect(done).toMatchObject({ id: `gh~octo~repo~${SHA}`, saved: true, private: false });
    expect(await readSavedIndex(done.id)).toMatchObject({ sha: SHA });

    // A reload: no runs, no memory copy, and any worker that starts would be counted.
    await resetFakesForReload();
    expect(FakeWorker.made).toHaveLength(0);
    expect(await readIndexFile(done.id, "project.json")).toBeDefined();
    expect((await hostedApi.project(done.id)).name).toBe("octo/repo");
    expect(FakeWorker.made).toHaveLength(0);
  });

  it("indexes a branch at the commit it resolves to, when that commit was never indexed", async () => {
    const run = startIndexRun({ owner: "octo", repo: "repo", ref: "main" });
    const [worker] = FakeWorker.made;
    expect(worker?.request).toMatchObject({ owner: "octo", repo: "repo", ref: "main", private: false });
    if (worker) doneFor(worker, { sha: SHA2, ref: "main" });
    const done = await run.result;
    expect(done).toMatchObject({ id: `gh~octo~repo~${SHA2}`, sha: SHA2, ref: "main", saved: true });
    expect(await readSavedIndex(`gh~octo~repo~${SHA2}`)).toMatchObject({ ref: "main" });
  });

  it("shares one run between duplicate requests for the same repository, and starts a new one after it finishes", async () => {
    const first = startIndexRun({ owner: "octo", repo: "repo" });
    const second = startIndexRun({ owner: "Octo", repo: "Repo" });
    expect(second).toBe(first);
    expect(FakeWorker.made).toHaveLength(1);
    if (FakeWorker.made[0]) doneFor(FakeWorker.made[0], { sha: SHA });
    await first.result;
    const third = startIndexRun({ owner: "octo", repo: "repo" });
    expect(third).not.toBe(first);
    expect(FakeWorker.made).toHaveLength(2);
  });

  it("cancels a run: the worker stops and the run rejects as cancelled", async () => {
    const run = startIndexRun({ owner: "octo", repo: "repo" });
    const [worker] = FakeWorker.made;
    run.cancel();
    expect(run.state).toBe("cancelled");
    expect(worker?.terminated).toBe(true);
    await expect(run.result).rejects.toMatchObject({ code: "cancelled" });
  });

  it("fails a run with the worker's code and the wait it asked for", async () => {
    const run = startIndexRun({ owner: "octo", repo: "repo" });
    const [worker] = FakeWorker.made;
    if (worker) errorFor(worker, "rate_limited", "GitHub is rate limiting this visitor", 42);
    const err = await run.result.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IndexRunError);
    expect(err).toMatchObject({ code: "rate_limited", retryAfter: 42, message: "GitHub is rate limiting this visitor" });
    expect(run.state).toBe("failed");
    expect(worker?.terminated).toBe(true);
  });

  it("turns a worker that crashes into a failed run", async () => {
    const run = startIndexRun({ owner: "octo", repo: "repo" });
    FakeWorker.made[0]?.crash();
    await expect(run.result).rejects.toMatchObject({ code: "worker_failed" });
    expect(run.state).toBe("failed");
  });

  it("keeps a finished index viewable in this tab when it cannot be saved", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await resetFakesStoreOnly();
    const run = startIndexRun({ owner: "octo", repo: "repo" });
    if (FakeWorker.made[0]) doneFor(FakeWorker.made[0], { sha: SHA });
    const done = await run.result;
    expect(done.saved).toBe(false);
    expect(done.saveError).toBeTruthy();
    expect(unsavedIndex(done.id)?.files["project.json"]).toBeDefined();
    expect((await hostedApi.project(done.id)).name).toBe("octo/repo");
    vi.unstubAllGlobals();
  });

  it("refuses a private run without the signed-in account, and one that is not for a commit", async () => {
    const noAccount = startIndexRun({ owner: "octo", repo: "repo", ref: SHA, private: true });
    await expect(noAccount.result).rejects.toMatchObject({ code: "auth_required" });
    const noSha = startIndexRun({ owner: "octo", repo: "repo", ref: "main", private: true, account: "octo" });
    await expect(noSha.result).rejects.toMatchObject({ code: "bad_request" });
    expect(FakeWorker.made).toHaveLength(0);
  });

  it("sign-out removes the saved private indexes and their owner records, and keeps public ones", async () => {
    const pub = await seedIndex({ owner: "octo", repo: "repo", sha: SHA });
    const priv = await seedIndex({ owner: "octo", repo: "secret", sha: SHA, private: true });
    recordPrivateOwner(priv, "octo");
    expect(privateOwnerOf(priv)).toBe("octo");
    await forgetPrivateIndexes();
    expect(await readSavedIndex(priv)).toBeUndefined();
    expect(privateOwnerOf(priv)).toBeUndefined();
    expect((await listSavedIndexes()).map((s) => s.id)).toEqual([pub]);
  });
});

/** A new tab: the runs and memory copies are gone, the saved store is not. Workers are counted from here. */
async function resetFakesForReload(): Promise<void> {
  resetIndexClientForTests();
  useFakeWorkers();
}

/** Re-opens the store after the test stubs IndexedDB away, so the next open sees the stub. */
async function resetFakesStoreOnly(): Promise<void> {
  await resetIndexStoreForTests();
}

// The base a page reads a saved public index under, and the worker it starts when none is kept.
describe("opening a saved index", () => {
  it("resolves a kept public commit to its saved base", async () => {
    const id = await seedIndex({ owner: "octo", repo: "repo", sha: SHA });
    expect(await hostedBaseFor("")(id)).toBe(`saved:${id}/`);
    expect(FakeWorker.made).toHaveLength(0);
  });
});
