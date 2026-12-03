import { realpathSync } from "node:fs";
import path from "node:path";
import { canonicalRoot } from "../cache/repo-id.js";
import { defaultHadesHome } from "../home/layout.js";

let memoizedDir: string | undefined;
let memoizedEnv: NodeJS.ProcessEnv | undefined;

function sameEnv(a: NodeJS.ProcessEnv, b: NodeJS.ProcessEnv): boolean {
  return a["HADES_EXTERNAL_TOOLS_DIR"] === b["HADES_EXTERNAL_TOOLS_DIR"];
}

/**
 * The External tools folder: `HADES_EXTERNAL_TOOLS_DIR` (must be absolute)
 * or `<Hades home>/external-tools`. Read once per process; use
 * `resetExternalToolsDirForTests` in tests. A folder inside the Repo being
 * scanned must never be used (callers check `isInsideRepoFolder`).
 */
export function externalToolsDir(
  env: NodeJS.ProcessEnv = process.env,
  hadesHome?: string,
): string {
  if (memoizedDir !== undefined && memoizedEnv !== undefined && sameEnv(memoizedEnv, env)) {
    return memoizedDir;
  }
  const raw = env["HADES_EXTERNAL_TOOLS_DIR"]?.trim() ?? "";
  const dir = raw === "" ? path.join(hadesHome ?? defaultHadesHome(), "external-tools") : raw;
  memoizedDir = dir;
  memoizedEnv = env;
  return dir;
}

/** Forget the memoised folder so tests can change the variable. */
export function resetExternalToolsDirForTests(): void {
  memoizedDir = undefined;
  memoizedEnv = undefined;
}

/** True when the External tools folder is equal to or inside the Repo root. */
export function isInsideRepoFolder(toolsDir: string, repoRoot: string): boolean {
  let root: string;
  try {
    root = canonicalRoot(repoRoot);
  } catch {
    // A Repo root that cannot be canonicalised (tests with fake paths):
    // compare lexically after normalisation.
    const fallbackRoot = path.resolve(repoRoot);
    const fallbackDir = path.resolve(toolsDir);
    const norm = (p: string): string =>
      process.platform === "win32" ? p.toLowerCase() : p;
    const nRoot = norm(fallbackRoot);
    const nDir = norm(fallbackDir);
    return nDir === nRoot || nDir.startsWith(`${nRoot}${path.sep}`);
  }
  try {
    const dir = canonicalDirForComparison(toolsDir);
    return dir === root || dir.startsWith(`${root}${path.sep}`);
  } catch {
    // Ancestor lookup failed for a reason other than a missing component:
    // reject the path by treating it as inside.
    return true;
  }
}

/**
 * Canonical form of a tools directory for containment checks. An existing
 * directory is canonicalised directly; a nonexistent one is resolved through
 * its nearest existing ancestor so symlinked ancestors cannot bypass the Repo
 * containment check. Throws when ancestor lookup fails for any reason other
 * than a missing component (callers treat that as inside).
 */
function canonicalDirForComparison(toolsDir: string): string {
  const resolved = path.resolve(toolsDir);
  try {
    return canonicalRoot(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
  // Walk up to the nearest existing ancestor, canonicalise it, then re-append
  // the missing remainder.
  let cur = resolved;
  const missing: string[] = [];
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) {
      // Filesystem root always exists; reaching here means an unexpected miss.
      throw new Error(`cannot resolve ancestor of ${toolsDir}`);
    }
    missing.unshift(path.basename(cur));
    cur = parent;
    try {
      const real = realpathSync.native(cur);
      const base = process.platform === "win32" ? real.toLowerCase() : real;
      return missing.length > 0 ? path.join(base, ...missing) : base;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      continue;
    }
  }
}
