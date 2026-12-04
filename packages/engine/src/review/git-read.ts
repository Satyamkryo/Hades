import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { INDEX_COPY_PREFIX, runGit, runGitBuffer, type GitBufferResult, type GitResult, type RunGitOptions } from "../git/exec.js";
import { registerTemp } from "../summon/temp-registry.js";

/** The empty tree. SHA-1 only; `validateRepo` rejects SHA-256 repos. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Every Judgment git call: optional locks off (git 2.15+, below the engine's minimum 2.30),
 * unquoted paths. Calls that read the index or working tree pass `indexFile` from
 * `withIndexCopy` (the flag alone does not stop `git diff` from rewriting the index).
 */
export function reviewGit(
  repo: string,
  args: string[],
  opts: RunGitOptions = {},
): Promise<GitResult> {
  return runGit(repo, ["--no-optional-locks", "-c", "core.quotePath=false", ...args], opts);
}

/**
 * Read-only wrapper around `runGitBuffer`: optional locks off,
 * `core.quotePath=false`, stdout as a Buffer (for `cat-file --batch`).
 */
export function reviewGitBuffer(
  repo: string,
  args: string[],
  opts: RunGitOptions = {},
): Promise<GitBufferResult> {
  return runGitBuffer(repo, ["--no-optional-locks", "-c", "core.quotePath=false", ...args], opts);
}

/** `<path>` when it is a regular file (links followed), else `undefined`. */
function existingFile(file: string): string | undefined {
  try {
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where the Repo's index is, found without a git call:
 * - `<repo>/.git` is a directory: `.git/index`;
 * - `<repo>/.git` is a file (linked worktree, submodule): the first `gitdir: <path>` line, a
 *   relative path resolved against the folder that holds the `.git` file, plus `/index`. A
 *   linked worktree therefore gets its own index (`.git/worktrees/<name>/index`);
 * - no such index file, or an unreadable or malformed `.git` file: `undefined`.
 */
export function indexPathOf(repo: string): string | undefined {
  const dotGit = path.join(repo, ".git");
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) return existingFile(path.join(dotGit, "index"));
    if (!stat.isFile() || stat.size > 4096) return undefined;
    const first = readFileSync(dotGit, "utf8").split("\n", 1)[0] ?? "";
    const line = first.endsWith("\r") ? first.slice(0, -1) : first;
    const prefix = "gitdir: ";
    if (!line.startsWith(prefix)) return undefined;
    const gitdir = line.slice(prefix.length);
    if (gitdir.length === 0) return undefined;
    return existingFile(path.join(path.resolve(path.dirname(dotGit), gitdir), "index"));
  } catch {
    return undefined;
  }
}

/**
 * Run `fn` with the path of a private COPY of the Repo's index, or `undefined` when the Repo has
 * no index file (then `fn` runs without a copy). The copy lives in a new
 * `hades-judgment-index-*` folder in the OS temp directory, registered with the temp registry,
 * and the folder is removed in `finally`, also on error and abort. Copying a file is not a git
 * call, so it does not count in the Target call counts.
 */
export async function withIndexCopy<T>(
  repo: string,
  fn: (indexFile: string | undefined) => Promise<T>,
): Promise<T> {
  const folder = await mkdtemp(path.join(os.tmpdir(), INDEX_COPY_PREFIX));
  registerTemp(folder);
  try {
    const copy = path.join(folder, "index");
    const source = indexPathOf(repo);
    if (source !== undefined) {
      const snapshot = async (from: string): Promise<void> => {
        const st = await stat(from);
        await copyFile(from, copy);
        // Keep the snapshot's mtime so git cannot treat racily-clean entries as clean
        // and skip a content check the original index required.
        await utimes(copy, st.atime, st.mtime);
      };
      try {
        await snapshot(source);
        return await fn(copy);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // The index vanished between the check and the copy: retry once, else use a
        // private nonexistent index so git can never create or rewrite the live index.
        const again = indexPathOf(repo);
        if (again !== undefined) {
          try {
            await snapshot(again);
            return await fn(copy);
          } catch (error2) {
            if ((error2 as NodeJS.ErrnoException).code !== "ENOENT") throw error2;
          }
        }
        return await fn(copy);
      }
    }
    // No live index: a private nonexistent path, never the live index.
    return await fn(copy);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
}
