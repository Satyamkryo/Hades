import { statSync } from "node:fs";
import path from "node:path";
import { HadesConfigError } from "../errors.js";

/** The git program to run: the value of `HADES_GIT_PATH`, or `git` from `PATH`. */
type Resolved = { binary: string } | { error: HadesConfigError };

let resolved: Resolved | undefined;

function isExistingFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function resolveBinary(): Resolved {
  const value = process.env["HADES_GIT_PATH"]?.trim() ?? "";
  if (value === "") return { binary: "git" };
  if (path.isAbsolute(value) && isExistingFile(value)) return { binary: value };
  return {
    error: new HadesConfigError("HADES_GIT_PATH must be an absolute path to an existing file"),
  };
}

/**
 * The git binary every engine git call runs. `HADES_GIT_PATH` is read once per process, on
 * the first call. A set value must be an absolute path to an existing file; otherwise every
 * call throws the same `HadesConfigError` (naming the variable) before anything runs.
 */
export function gitBinary(): string {
  resolved ??= resolveBinary();
  if ("error" in resolved) throw resolved.error;
  return resolved.binary;
}

/** Forget the memoised result so a test can change `HADES_GIT_PATH`. Not exported from index.ts. */
export function resetGitBinaryForTests(): void {
  resolved = undefined;
}
