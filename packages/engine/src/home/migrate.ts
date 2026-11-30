import { constants } from "node:fs";
import { copyFile, link, mkdir, readFile, readdir, rm, stat, unlink, utimes } from "node:fs/promises";
import path from "node:path";
import { canonicalRoot, repoId } from "../cache/repo-id.js";
import { legacyReportsDir, reportsDir } from "./layout.js";

/** One attempt per (Hades home, Repo) per process; a failed attempt is not retried here. */
const attempts = new Map<string, Promise<string[]>>();
/** Files that belong to no known Repo are warned about once per process, not once per Repo. */
const warnedFiles = new Set<string>();

/** Same normalisation `findNewestReport` uses; never throws for missing paths. */
function safeCanonical(value: string): string {
  try {
    return canonicalRoot(value);
  } catch {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}

function homeKey(hadesHome: string): string {
  const resolved = path.resolve(hadesHome);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function codeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "UNKNOWN";
}

/** Errors from `link` that mean "this file system has no hard links (here)". */
const NO_LINK_CODES = new Set(["EXDEV", "EPERM", "ENOTSUP", "EINVAL"]);

/**
 * Remove `src` after its bytes are known to be at the destination. A file that is
 * already gone (a concurrent run moved it) counts as done.
 */
async function removeSource(src: string, name: string, warnings: string[]): Promise<void> {
  try {
    await unlink(src);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT") return;
    warnings.push(`report ${name} copied but the old file could not be removed (${code})`);
  }
}

/** The destination name already exists: equal bytes remove the source, different bytes keep it. */
async function resolveExisting(src: string, dst: string, name: string, warnings: string[]): Promise<void> {
  let a: Buffer;
  let b: Buffer;
  try {
    [a, b] = await Promise.all([readFile(src), readFile(dst)]);
  } catch (error) {
    const code = codeOf(error);
    // The source vanished: a concurrent run already moved it.
    if (code === "ENOENT") return;
    warnings.push(`report ${name} left in place: cannot be compared (${code})`);
    return;
  }
  if (a.equals(b)) {
    await removeSource(src, name, warnings);
  } else {
    warnings.push(`report ${name} left in place: a different report with that name exists`);
  }
}

/**
 * No hard links: copy straight to the destination with COPYFILE_EXCL, which never
 * overwrites and needs no hard links (a second `link` would fail the same way).
 * A destination this call created is removed again on any later failure.
 */
async function copyMove(src: string, dst: string, name: string, warnings: string[]): Promise<void> {
  let dstMade = false;
  try {
    const st = await stat(src);
    try {
      await copyFile(src, dst, constants.COPYFILE_EXCL);
    } catch (error) {
      // A different report with this name survives; equal bytes remove the source.
      if (codeOf(error) === "EEXIST") return resolveExisting(src, dst, name, warnings);
      throw error;
    }
    dstMade = true;
    await utimes(dst, st.atime, st.mtime);
    const [a, b] = await Promise.all([readFile(src), readFile(dst)]);
    if (!a.equals(b)) {
      warnings.push(`report ${name} left in place: copy differs from the original`);
      return;
    }
    dstMade = false;
    await removeSource(src, name, warnings);
  } catch (error) {
    const code = codeOf(error);
    if (code !== "ENOENT") {
      warnings.push(`report ${name} left in place: cannot be copied (${code})`);
    }
  } finally {
    if (dstMade) await rm(dst, { force: true }).catch(() => undefined);
  }
}

/** Move one report with link + unlink. Never overwrites; never deletes unless the bytes are at `dst`. */
async function moveReport(src: string, dst: string, name: string, warnings: string[]): Promise<void> {
  try {
    await link(src, dst);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT") return; // source already moved by a concurrent run
    if (code === "EEXIST") return resolveExisting(src, dst, name, warnings);
    if (NO_LINK_CODES.has(code)) return copyMove(src, dst, name, warnings);
    warnings.push(`report ${name} left in place: cannot be moved (${code})`);
    return;
  }
  // Same inode: the bytes are at `dst` now.
  await removeSource(src, name, warnings);
}

async function migrate(hadesHome: string, repoRoot: string): Promise<string[]> {
  const warnings: string[] = [];
  const legacy = legacyReportsDir(hadesHome);
  let names: string[];
  try {
    names = await readdir(legacy);
  } catch (error) {
    const code = codeOf(error);
    if (code !== "ENOENT") warnings.push(`legacy reports folder cannot be listed (${code})`);
    return warnings;
  }
  const wanted = safeCanonical(repoRoot);
  const destDir = reportsDir(hadesHome, repoRoot);
  let destReady = false;
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    const src = path.join(legacy, name);
    const warnOnce = (text: string): void => {
      const fileKey = `${homeKey(hadesHome)}|${name}`;
      if (warnedFiles.has(fileKey)) return;
      warnedFiles.add(fileKey);
      warnings.push(text);
    };
    let text: string;
    try {
      text = await readFile(src, "utf8");
    } catch (error) {
      const code = codeOf(error);
      if (code !== "ENOENT") warnOnce(`report ${name} left in place: cannot be read (${code})`);
      continue;
    }
    let repo: unknown;
    try {
      repo = (JSON.parse(text) as { repo?: unknown } | null)?.repo;
    } catch {
      warnOnce(`report ${name} left in place: invalid JSON`);
      continue;
    }
    if (typeof repo !== "string") {
      warnOnce(`report ${name} left in place: invalid report`);
      continue;
    }
    if (safeCanonical(repo) !== wanted) continue;
    try {
      if (!destReady) {
        await mkdir(destDir, { recursive: true });
        destReady = true;
      }
    } catch (error) {
      warnings.push(`report ${name} left in place: cannot create the Repo folder (${codeOf(error)})`);
      return warnings;
    }
    await moveReport(src, path.join(destDir, name), name, warnings);
  }
  return warnings;
}

/**
 * Move this Repo's reports from the old shared folder `<home>/reports` into
 * `<home>/<repo-id>/reports`. Runs at most once per process per Repo (later and
 * concurrent calls return `[]`). Hard links keep each file's mtime and never overwrite.
 * A file is deleted only when the same bytes exist at the destination. Returns warnings
 * (file name and error code only); a failure never throws.
 */
export async function migrateLegacyReports(hadesHome: string, repoRoot: string): Promise<string[]> {
  let id: string;
  try {
    id = repoId(repoRoot);
  } catch {
    return []; // the repo does not exist, so it has no folder and no reports to move
  }
  const key = `${homeKey(hadesHome)}|${id}`;
  const running = attempts.get(key);
  if (running !== undefined) {
    await running.catch(() => undefined);
    return [];
  }
  const attempt = migrate(hadesHome, repoRoot).catch((error: unknown) => [
    `legacy reports could not be moved (${codeOf(error)})`,
  ]);
  attempts.set(key, attempt);
  return attempt;
}
