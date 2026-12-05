/**
 * The process object the indexer reads: pid, env, argv, cwd, the two output streams, nextTick. browser is true, so
 * code and TypeScript can tell this is not Node. Anything that needs a real OS process throws when called.
 */

export const process = {
  browser: true as const,
  platform: "browser" as const,
  pid: 1,
  argv: [] as string[],
  env: {} as Record<string, string | undefined>,
  exitCode: undefined as number | undefined,
  versions: {} as Record<string, string>,
  cwd(): string {
    return "/";
  },
  exit(code?: number): never {
    throw new Error(`process.exit(${code ?? 0}) is not available in the browser`);
  },
  nextTick(fn: (...args: unknown[]) => void, ...args: unknown[]): void {
    queueMicrotask(() => fn(...args));
  },
  stdout: {
    write(text: string): boolean {
      console.log(text.replace(/\n$/, ""));
      return true;
    },
  },
  stderr: {
    write(text: string): boolean {
      console.error(text.replace(/\n$/, ""));
      return true;
    },
  },
};

export default process;
