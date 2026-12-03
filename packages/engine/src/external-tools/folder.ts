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
  try {
    const root = canonicalRoot(repoRoot);
    const dir = canonicalRoot(path.resolve(toolsDir));
    return dir === root || dir.startsWith(`${root}${path.sep}`);
  } catch {
    // A Repo root that cannot be canonicalised (tests with fake paths):
    // compare lexically after normalisation.
    const root = path.resolve(repoRoot);
    const dir = path.resolve(toolsDir);
    const norm = (p: string): string =>
      process.platform === "win32" ? p.toLowerCase() : p;
    const nRoot = norm(root);
    const nDir = norm(dir);
    return nDir === nRoot || nDir.startsWith(`${nRoot}${path.sep}`);
  }
}
