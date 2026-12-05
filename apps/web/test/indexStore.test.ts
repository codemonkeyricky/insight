import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IndexStoreError,
  MAX_SAVED,
  deleteIndex,
  deletePrivateIndexes,
  hasIndex,
  latestSavedIndex,
  listSavedIndexes,
  readIndexFile,
  readSavedIndex,
  resetIndexStoreForTests,
  saveIndex,
  setIndexStoreClock,
  type IndexMeta,
  type SaveIndexInput,
} from "../src/indexStore";

const META: IndexMeta = { capturedAt: "2026-01-01T00:00:00Z", commit: "abc", nodes: 3, edges: 2, files: 2 };

function input(id: string, overrides: Partial<SaveIndexInput> = {}): SaveIndexInput {
  return {
    id,
    owner: "acme",
    repo: "web",
    sha: `sha-${id}`,
    private: false,
    meta: META,
    files: new Map([
      ["graph.json", `{"id":"${id}"}`],
      ["project.json", `{"p":"${id}"}`],
    ]),
    ...overrides,
  };
}

/** Each save gets the next millisecond, so age order is the order of the calls. */
function useCountingClock() {
  let t = 1000;
  setIndexStoreClock(() => ++t);
}

/** Wraps IDBObjectStore.put so a test can make it throw; calls past the scripted ones go through. */
function stubPut(fail: (call: number) => Error | undefined) {
  const original = IDBObjectStore.prototype.put;
  let call = 0;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
    call++;
    const err = fail(call);
    if (err) throw err;
    return original.apply(this, args as Parameters<IDBObjectStore["put"]>) as IDBRequest<IDBValidKey>;
  } as IDBObjectStore["put"]);
}

function quotaError(): DOMException {
  return new DOMException("the browser is out of storage", "QuotaExceededError");
}

beforeEach(async () => {
  await resetIndexStoreForTests();
  useCountingClock();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await resetIndexStoreForTests();
});

describe("indexStore round trip", () => {
  it("saves an index and reads back its record and files", async () => {
    await saveIndex(input("gh~acme~web~a", { ref: "main" }));

    expect(await hasIndex("gh~acme~web~a")).toBe(true);
    const rec = await readSavedIndex("gh~acme~web~a");
    expect(rec).toMatchObject({
      id: "gh~acme~web~a",
      owner: "acme",
      repo: "web",
      sha: "sha-gh~acme~web~a",
      ref: "main",
      private: false,
      meta: META,
    });
    expect(rec).not.toHaveProperty("files");
    expect(await readIndexFile("gh~acme~web~a", "graph.json")).toBe('{"id":"gh~acme~web~a"}');
    expect(await readIndexFile("gh~acme~web~a", "missing.json")).toBeUndefined();
  });

  it("accepts a plain object for files", async () => {
    await saveIndex(input("x", { files: { "a.json": "1" } }));
    expect(await readIndexFile("x", "a.json")).toBe("1");
  });

  it("reports missing indexes as absent", async () => {
    expect(await hasIndex("nope")).toBe(false);
    expect(await readSavedIndex("nope")).toBeUndefined();
    expect(await readIndexFile("nope", "graph.json")).toBeUndefined();
  });

  it("lists without loading file contents, newest first", async () => {
    await saveIndex(input("first"));
    await saveIndex(input("second"));

    const list = await listSavedIndexes();
    expect(list.map((i) => i.id)).toEqual(["second", "first"]);
    for (const item of list) expect(item).not.toHaveProperty("files");
    expect(list[0].savedAt).toBeGreaterThan(list[1].savedAt);
  });
});

describe("replace", () => {
  it("saving the same id replaces the record and its files", async () => {
    await saveIndex(input("a", { files: { "x.json": "1", "z.json": "9" } }));
    await saveIndex(input("a", { sha: "new-sha", files: { "x.json": "2", "y.json": "3" } }));

    const list = await listSavedIndexes();
    expect(list).toHaveLength(1);
    expect(list[0].sha).toBe("new-sha");
    expect(await readIndexFile("a", "x.json")).toBe("2");
    expect(await readIndexFile("a", "y.json")).toBe("3");
    expect(await readIndexFile("a", "z.json")).toBeUndefined();
  });
});

describe("eviction", () => {
  it("keeps MAX_SAVED indexes and drops the oldest by save time", async () => {
    expect(MAX_SAVED).toBe(12);
    for (let i = 1; i <= 13; i++) await saveIndex(input(`i${i}`));

    const ids = (await listSavedIndexes()).map((i) => i.id);
    expect(ids).toHaveLength(12);
    expect(ids).toEqual(["i13", "i12", "i11", "i10", "i9", "i8", "i7", "i6", "i5", "i4", "i3", "i2"]);
    expect(await hasIndex("i1")).toBe(false);
    expect(await readIndexFile("i1", "graph.json")).toBeUndefined();
  });

  it("re-saving an index makes it the newest", async () => {
    await saveIndex(input("old"));
    for (let i = 1; i <= 11; i++) await saveIndex(input(`n${i}`));
    // Re-saving "old" makes it the newest, so the next save drops n1 instead.
    await saveIndex(input("old"));
    await saveIndex(input("extra"));

    expect(await hasIndex("old")).toBe(true);
    expect(await hasIndex("n1")).toBe(false);
    expect(await hasIndex("n2")).toBe(true);
  });
});

describe("quota", () => {
  it("drops the oldest other index and retries when the browser is out of room", async () => {
    await saveIndex(input("a"));
    await saveIndex(input("b"));
    await saveIndex(input("c"));

    // The first two put calls of the next save fail with a quota error, the third succeeds.
    stubPut((call) => (call <= 2 ? quotaError() : undefined));
    await saveIndex(input("d"));

    const ids = (await listSavedIndexes()).map((i) => i.id);
    expect(ids).toEqual(["d", "c"]);
    expect(await readIndexFile("d", "graph.json")).toBe('{"id":"d"}');
    expect(await readIndexFile("a", "graph.json")).toBeUndefined();
    expect(await readIndexFile("b", "graph.json")).toBeUndefined();
  });

  it("throws a clear IndexStoreError when nothing is left to drop", async () => {
    await saveIndex(input("only"));
    stubPut(() => quotaError());

    const attempt = saveIndex(input("big"));
    await expect(attempt).rejects.toBeInstanceOf(IndexStoreError);
    await expect(attempt).rejects.toThrow("not enough browser storage for this index");

    // Everything else was dropped on the way, and the failed index was not written.
    expect(await listSavedIndexes()).toEqual([]);
    expect(await hasIndex("big")).toBe(false);
  });
});

describe("no partial write", () => {
  it("a failed save leaves no record and no files", async () => {
    // Fails on the first put, which is the record itself, with a non-quota error.
    stubPut(() => new DOMException("constraint failed", "ConstraintError"));

    await expect(saveIndex(input("broken"))).rejects.toBeInstanceOf(IndexStoreError);
    vi.restoreAllMocks();

    expect(await hasIndex("broken")).toBe(false);
    expect(await readIndexFile("broken", "graph.json")).toBeUndefined();
    expect(await readIndexFile("broken", "project.json")).toBeUndefined();
  });

  it("a failed replace keeps the previous index intact", async () => {
    await saveIndex(input("keep", { files: { "x.json": "old" } }));

    // The record write succeeds, then a file write fails: the whole replace must roll back.
    const original = IDBObjectStore.prototype.put;
    let call = 0;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
      call++;
      if (call === 2) throw new DOMException("constraint failed", "ConstraintError");
      return original.apply(this, args as Parameters<IDBObjectStore["put"]>) as IDBRequest<IDBValidKey>;
    } as IDBObjectStore["put"]);

    await expect(saveIndex(input("keep", { sha: "new", files: { "x.json": "new", "y.json": "new" } }))).rejects.toBeInstanceOf(
      IndexStoreError,
    );
    vi.restoreAllMocks();

    expect((await readSavedIndex("keep"))?.sha).toBe("sha-keep");
    expect(await readIndexFile("keep", "x.json")).toBe("old");
    expect(await readIndexFile("keep", "y.json")).toBeUndefined();
  });
});

describe("latest per repo", () => {
  it("returns the newest index of a repository, ignoring case", async () => {
    await saveIndex(input("one", { owner: "Acme", repo: "Web", sha: "s1" }));
    await saveIndex(input("two", { owner: "acme", repo: "web", sha: "s2" }));
    await saveIndex(input("three", { owner: "acme", repo: "other", sha: "s3" }));

    expect((await latestSavedIndex("ACME", "WEB"))?.sha).toBe("s2");
    expect((await latestSavedIndex("acme", "other"))?.sha).toBe("s3");
    expect(await latestSavedIndex("acme", "missing")).toBeUndefined();
  });
});

describe("delete", () => {
  it("deleteIndex removes the record and its files", async () => {
    await saveIndex(input("gone"));
    await saveIndex(input("kept"));
    await deleteIndex("gone");

    expect(await hasIndex("gone")).toBe(false);
    expect(await readIndexFile("gone", "graph.json")).toBeUndefined();
    expect(await hasIndex("kept")).toBe(true);
  });

  it("deletePrivateIndexes removes only private indexes and their files", async () => {
    await saveIndex(input("pub1"));
    await saveIndex(input("priv1", { private: true }));
    await saveIndex(input("priv2", { private: true, files: { "a.json": "secret" } }));
    await saveIndex(input("pub2"));

    await deletePrivateIndexes();

    expect((await listSavedIndexes()).map((i) => i.id)).toEqual(["pub2", "pub1"]);
    expect(await readIndexFile("priv2", "a.json")).toBeUndefined();
    expect(await readIndexFile("pub1", "graph.json")).toBe('{"id":"pub1"}');
  });
});

describe("unavailable storage", () => {
  it("rejects with a clear IndexStoreError when IndexedDB is missing", async () => {
    await resetIndexStoreForTests();
    vi.stubGlobal("indexedDB", undefined);

    await expect(hasIndex("any")).rejects.toBeInstanceOf(IndexStoreError);
    await expect(hasIndex("any")).rejects.toThrow("browser storage is not available");
    await expect(saveIndex(input("x"))).rejects.toBeInstanceOf(IndexStoreError);
  });

  it("recovers once IndexedDB is back, because a failed open is not cached", async () => {
    await resetIndexStoreForTests();
    const real = globalThis.indexedDB;
    vi.stubGlobal("indexedDB", undefined);
    await expect(hasIndex("any")).rejects.toBeInstanceOf(IndexStoreError);

    vi.stubGlobal("indexedDB", real);
    await saveIndex(input("back"));
    expect(await hasIndex("back")).toBe(true);
  });
});
