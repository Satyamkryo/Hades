import { realpathSync } from "node:fs";
import path from "node:path";
import { canonicalRoot } from "../cache/repo-id.js";
import { HadesConfigError } from "../errors.js";

/** True when `child` is `parent` or below it. Pure path comparison, no file system access. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function foldCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/**
 * A path made comparable: resolve links on the part that exists, keep the part that does not,
 * and fold case on Windows.
 */
export function canonicalForComparison(value: string): string {
  const absolute = path.resolve(value);
  const missing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      let resolved = realpathSync.native(current);
      for (let i = missing.length - 1; i >= 0; i--) {
        resolved = path.join(resolved, missing[i]!);
      }
      return foldCase(resolved);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return foldCase(absolute);
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Throws a `HadesConfigError` when `file` is inside the Repo (links resolved, case folded on
 * Windows). Hades files (briefs, verdicts, caches) must never be written into the user's Repo.
 */
export function assertOutsideRepo(repo: string, file: string): void {
  if (isInside(canonicalForComparison(canonicalRoot(repo)), canonicalForComparison(file))) {
    throw new HadesConfigError(`Refusing to write inside the Repo: ${file}`);
  }
}
