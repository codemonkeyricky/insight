/** better-sqlite3 is a native module with no browser build. Constructing a database throws; importing does not. */

export default class Database {
  constructor(_file: string, _options?: unknown) {
    throw new Error("better-sqlite3 is not available in the browser");
  }
}
