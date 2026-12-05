// Browser storage for finished indexes. The hosted site indexes a repository in the visitor's browser and keeps the
// result in IndexedDB, one database for the whole site, instead of on a server. Each index is one record (its
// metadata) plus one record per file it wrote. A save writes both in one transaction, so a failed save leaves no
// half-written index behind. At most MAX_SAVED indexes are kept; the oldest by save time go first.
//
// Listing reads only the metadata store, so file contents are loaded only by readIndexFile.

export const MAX_SAVED = 12;

const DB_NAME = "insight-indexes";
const DB_VERSION = 1;
const INDEXES = "indexes";
const FILES = "files";

/** A storage failure with a message fit to show the visitor. `detail` keeps the underlying error. */
export class IndexStoreError extends Error {
  readonly detail: unknown;

  constructor(message: string, detail?: unknown) {
    super(message);
    this.name = "IndexStoreError";
    this.detail = detail;
  }
}

/** The repository facts an export records (apps/export ExportMeta). */
export interface IndexMeta {
  capturedAt: string;
  commit: string;
  nodes: number;
  edges: number;
  files: number;
}

export interface SaveIndexInput {
  /** The project id: gh~<owner>~<repo>~<sha> or ghp~<owner>~<repo>~<sha>. Saving the same id replaces the index. */
  id: string;
  owner: string;
  repo: string;
  sha: string;
  ref?: string;
  private: boolean;
  meta: IndexMeta;
  /** File name -> content, as exportProject returns them. */
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

/** An index's record, without its files. */
export interface SavedIndex {
  id: string;
  owner: string;
  repo: string;
  sha: string;
  ref?: string;
  private: boolean;
  meta: IndexMeta;
  /** Milliseconds since the epoch when the index was saved. */
  savedAt: number;
}

interface StoredIndex extends SavedIndex {
  /** Tie-break for saves in the same millisecond: a higher seq is newer. */
  seq: number;
}

interface StoredFile {
  id: string;
  name: string;
  content: string;
}

let clock: () => number = () => Date.now();

/** Tests only: replace the save-time clock. Pass undefined to restore Date.now. */
export function setIndexStoreClock(now: (() => number) | undefined): void {
  clock = now ?? (() => Date.now());
}

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    let factory: IDBFactory | undefined;
    try {
      factory = globalThis.indexedDB ?? undefined;
    } catch {
      factory = undefined;
    }
    if (!factory) {
      reject(new IndexStoreError("browser storage is not available in this window, so the index cannot be kept"));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(new IndexStoreError("browser storage could not be opened in this window", e));
      return;
    }
    let gaveUp = false;
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(INDEXES)) db.createObjectStore(INDEXES, { keyPath: "id" });
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath: ["id", "name"] });
    };
    request.onblocked = () => {
      gaveUp = true;
      reject(new IndexStoreError("browser storage is busy in another tab; close other tabs of this site and try again"));
    };
    request.onerror = () => {
      gaveUp = true;
      reject(new IndexStoreError("browser storage could not be opened in this window", request.error));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (gaveUp) {
        db.close();
        return;
      }
      // Another tab upgrading the database: let go of this connection, the next call reopens it.
      db.onversionchange = () => {
        db.close();
        if (dbPromise === pending) dbPromise = undefined;
      };
      resolve(db);
    };
  });
  dbPromise = pending;
  // A failed open is not cached, so a later call tries again.
  pending.catch(() => {
    if (dbPromise === pending) dbPromise = undefined;
  });
  return pending;
}

function storeError(e: unknown, what = "browser storage failed"): IndexStoreError {
  if (e instanceof IndexStoreError) return e;
  const message = e instanceof Error ? e.message : String(e);
  return new IndexStoreError(`${what}: ${message}`, e);
}

/** True for the quota error a request or an aborted transaction reports when the browser has no room left. */
export function isQuotaError(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name;
  const code = (e as { code?: unknown } | null)?.code;
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || code === 22;
}

interface Tx {
  tx: IDBTransaction;
  /** Run fn with the request's result once it succeeds. A throw inside fn aborts the whole transaction. */
  on: <R>(request: IDBRequest<R>, fn: (result: R) => void) => void;
}

/**
 * Runs work in one transaction over the given stores. work sets the value to resolve with (via set) and may
 * queue any number of requests; if anything throws or a request fails, the transaction aborts and nothing in it
 * is written.
 */
function runTx<T>(
  stores: string[],
  mode: IDBTransactionMode,
  work: (t: Tx, set: (value: T) => void) => void,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let tx: IDBTransaction;
        try {
          tx = db.transaction(stores, mode);
        } catch (e) {
          reject(storeError(e, "browser storage is not usable"));
          return;
        }
        let result: T | undefined;
        let failed = false;
        let failure: unknown;
        const fail = (e: unknown) => {
          if (!failed) {
            failed = true;
            failure = e;
          }
          try {
            tx.abort();
          } catch {
            // Already finished or aborting.
          }
        };
        tx.oncomplete = () => resolve(result as T);
        tx.onabort = () => reject(failed ? failure : (tx.error ?? new IndexStoreError("browser storage aborted the save")));
        const t: Tx = {
          tx,
          on: (request, fn) => {
            request.onsuccess = () => {
              try {
                fn(request.result);
              } catch (e) {
                fail(e);
              }
            };
          },
        };
        try {
          work(t, (value) => {
            result = value;
          });
        } catch (e) {
          fail(e);
        }
      }),
  );
}

function toEntries(files: SaveIndexInput["files"]): [string, string][] {
  return files instanceof Map
    ? Array.from((files as ReadonlyMap<string, string>).entries())
    : Object.entries(files as Readonly<Record<string, string>>);
}

/** Every file of one index: the key range from [id] up to (not including) any [id, name]-sorted-after-array bound. */
function filesRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id], [id, []]);
}

function deleteFilesOf(files: IDBObjectStore, id: string): void {
  files.delete(filesRange(id));
}

function sortOldestFirst(list: StoredIndex[]): StoredIndex[] {
  return list.sort((a, b) => a.savedAt - b.savedAt || a.seq - b.seq);
}

function toSaved(r: StoredIndex): SavedIndex {
  return {
    id: r.id,
    owner: r.owner,
    repo: r.repo,
    sha: r.sha,
    ref: r.ref,
    private: r.private,
    meta: r.meta,
    savedAt: r.savedAt,
  };
}

/** Drops the oldest index other than exceptId. Returns false when there is no other index to drop. */
function dropOldestOther(exceptId: string): Promise<boolean> {
  return runTx<boolean>([INDEXES, FILES], "readwrite", (t, set) => {
    const indexes = t.tx.objectStore(INDEXES);
    const files = t.tx.objectStore(FILES);
    t.on(indexes.getAll(), (all: StoredIndex[]) => {
      const oldest = sortOldestFirst(all.filter((r) => r.id !== exceptId))[0];
      if (!oldest) {
        set(false);
        return;
      }
      indexes.delete(oldest.id);
      deleteFilesOf(files, oldest.id);
      set(true);
    });
  });
}

/**
 * Saves an index, replacing any index with the same id, then keeps only the MAX_SAVED newest. If the browser is out
 * of room, the oldest other index is dropped and the save retried; when nothing is left to drop, this throws an
 * IndexStoreError. A save that fails writes nothing.
 */
export async function saveIndex(input: SaveIndexInput): Promise<void> {
  const entries = toEntries(input.files);
  for (;;) {
    try {
      await runTx<void>([INDEXES, FILES], "readwrite", (t, set) => {
        const indexes = t.tx.objectStore(INDEXES);
        const files = t.tx.objectStore(FILES);
        t.on(indexes.getAll(), (all: StoredIndex[]) => {
          const seq = all.reduce((max, r) => Math.max(max, r.seq), 0) + 1;
          const record: StoredIndex = {
            id: input.id,
            owner: input.owner,
            repo: input.repo,
            sha: input.sha,
            ref: input.ref,
            private: input.private,
            meta: input.meta,
            savedAt: clock(),
            seq,
          };
          deleteFilesOf(files, input.id);
          indexes.put(record);
          for (const [name, content] of entries) {
            files.put({ id: input.id, name, content } satisfies StoredFile);
          }
          const others = sortOldestFirst(all.filter((r) => r.id !== input.id));
          let count = others.length + 1;
          for (const old of others) {
            if (count <= MAX_SAVED) break;
            indexes.delete(old.id);
            deleteFilesOf(files, old.id);
            count--;
          }
          set();
        });
      });
      return;
    } catch (e) {
      if (!isQuotaError(e)) throw storeError(e, "could not save this index");
      const dropped = await dropOldestOther(input.id);
      if (!dropped) throw new IndexStoreError("not enough browser storage for this index", e);
    }
  }
}

/** One file of a saved index, or undefined when the index or the file is not there. */
export function readIndexFile(id: string, name: string): Promise<string | undefined> {
  return runTx<string | undefined>([FILES], "readonly", (t, set) => {
    t.on(t.tx.objectStore(FILES).get([id, name]), (rec: StoredFile | undefined) => set(rec?.content));
  });
}

/** The record of a saved index, without its files, or undefined. */
export function readSavedIndex(id: string): Promise<SavedIndex | undefined> {
  return runTx<SavedIndex | undefined>([INDEXES], "readonly", (t, set) => {
    t.on(t.tx.objectStore(INDEXES).get(id), (rec: StoredIndex | undefined) => set(rec ? toSaved(rec) : undefined));
  });
}

export async function hasIndex(id: string): Promise<boolean> {
  return (await readSavedIndex(id)) !== undefined;
}

/** Every saved index, newest first. Reads metadata only. */
export async function listSavedIndexes(): Promise<SavedIndex[]> {
  const all = await runTx<StoredIndex[]>([INDEXES], "readonly", (t, set) => {
    t.on(t.tx.objectStore(INDEXES).getAll(), (rows: StoredIndex[]) => set(rows));
  });
  return sortOldestFirst(all).reverse().map(toSaved);
}

/** The newest saved index of a repository. The owner and repo names compare case-insensitively. */
export async function latestSavedIndex(owner: string, repo: string): Promise<SavedIndex | undefined> {
  const o = owner.toLowerCase();
  const r = repo.toLowerCase();
  return (await listSavedIndexes()).find((i) => i.owner.toLowerCase() === o && i.repo.toLowerCase() === r);
}

export function deleteIndex(id: string): Promise<void> {
  return runTx<void>([INDEXES, FILES], "readwrite", (t, set) => {
    t.tx.objectStore(INDEXES).delete(id);
    deleteFilesOf(t.tx.objectStore(FILES), id);
    set();
  });
}

/** Removes every private index (and its files). Called on sign-out. */
export function deletePrivateIndexes(): Promise<void> {
  return runTx<void>([INDEXES, FILES], "readwrite", (t, set) => {
    const indexes = t.tx.objectStore(INDEXES);
    const files = t.tx.objectStore(FILES);
    t.on(indexes.getAll(), (all: StoredIndex[]) => {
      for (const r of all) {
        if (!r.private) continue;
        indexes.delete(r.id);
        deleteFilesOf(files, r.id);
      }
      set();
    });
  });
}

/**
 * Tests only: close the cached connection, delete the database and restore the clock, so the next call starts from
 * an empty store and reopens the database.
 */
export async function resetIndexStoreForTests(): Promise<void> {
  clock = () => Date.now();
  const pending = dbPromise;
  dbPromise = undefined;
  if (pending) {
    try {
      (await pending).close();
    } catch {
      // It never opened, so there is nothing to close.
    }
  }
  const factory = globalThis.indexedDB;
  if (!factory) return;
  await new Promise<void>((resolve) => {
    const request = factory.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}
