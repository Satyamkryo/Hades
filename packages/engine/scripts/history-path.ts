import { realpathSync } from "node:fs";
import path from "node:path";
import { defaultHadesHome, historyDir } from "../src/home/layout.js";

/**
 * True when `file` is the repo root itself or a relative descendant of it.
 * Outside destinations (`..`, `../...`) and absolute results (different
 * Windows drives) are not inside.
 */
export function isInsideRepo(repo: string, file: string): boolean {
  const rel = path.relative(path.resolve(repo), path.resolve(file));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Resolve symlinks in the nearest existing ancestor of `p`, then append the
 * components that do not exist yet. Lets a not-yet-created destination be
 * compared by its real location.
 */
export function canonicalPath(p: string): string {
  let current = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Build `<hadesHome>/<repo-id>/history/<name>-<short sha>-<timestamp>.json`.
 * Throws if the resulting path would be inside the target repo.
 */
export function historyPath(
  repo: string,
  headSha: string | null,
  now: Date = new Date(),
  hadesHome: string = defaultHadesHome(),
): string {
  const name = path.basename(repo).replace(/[^A-Za-z0-9._-]/g, "_") || "repo";
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const file = path.resolve(
    historyDir(hadesHome, repo),
    `${name}-${headSha?.slice(0, 7) ?? "empty"}-${stamp}.json`,
  );
  if (isInsideRepo(canonicalPath(repo), canonicalPath(file))) {
    throw new Error(`Refusing to write history inside the target repo: ${file}`);
  }
  return file;
}
