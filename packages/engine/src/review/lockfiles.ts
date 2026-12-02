/** Last path segments that mark a Lockfile (Requirement 4.7). */
export const LOCKFILE_NAMES: readonly string[] = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "npm-shrinkwrap.json",
  "bun.lockb",
];

/** True when the last segment of `path` (either separator) is a Lockfile name. */
export function isLockfile(path: string): boolean {
  const last = path.replace(/\\/g, "/").split("/").pop() ?? "";
  return LOCKFILE_NAMES.includes(last);
}
