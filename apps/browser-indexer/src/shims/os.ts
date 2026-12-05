/** node:os: the virtual home and temp folders. The values are fixed, since a browser has no user account. */

export const EOL = "\n";
export const HOME_DIR = "/home/browser";
export const TMP_DIR = "/tmp";

export function homedir(): string {
  return HOME_DIR;
}

export function tmpdir(): string {
  return TMP_DIR;
}
