/** node:child_process: the browser runs no processes. Each function throws when called, never at import. */

function unavailable(name: string): never {
  throw new Error(`child_process.${name} is not available in the browser`);
}

export function execFileSync(..._args: unknown[]): never {
  return unavailable("execFileSync");
}

export function execFile(..._args: unknown[]): never {
  return unavailable("execFile");
}

export function spawn(..._args: unknown[]): never {
  return unavailable("spawn");
}

export function spawnSync(..._args: unknown[]): never {
  return unavailable("spawnSync");
}

export function exec(..._args: unknown[]): never {
  return unavailable("exec");
}

export function fork(..._args: unknown[]): never {
  return unavailable("fork");
}
