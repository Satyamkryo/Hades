// Helpers to compare the `.git` folder before and after a Judgment, with the one allowance of
// Requirement 4.1.2: in a split-index repo the modification time of the `.git/sharedindex.<sha>`
// file the index points to may change, if its bytes and size are identical. Nothing else may.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import path from "node:path";

/** Every entry under `.git` (files and folders): relative path -> "size:mtimeMs". */
export function listGit(repoDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs)) {
      const a = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(a);
      out.set(r, `${st.isDirectory() ? "dir" : st.size}:${st.mtimeMs}`);
      if (st.isDirectory()) walk(a, r);
    }
  };
  walk(path.join(repoDir, ".git"), "");
  return out;
}

export function diffListings(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of after) {
    if (!before.has(k)) out.push(`added ${k}`);
    else if (before.get(k) !== v) out.push(`changed ${k} (${before.get(k)} -> ${v})`);
  }
  for (const k of before.keys()) if (!after.has(k)) out.push(`removed ${k}`);
  return out.sort();
}

/** sha256 of every `.git/sharedindex.*` file, by name. */
export function sharedIndexHashes(repoDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const root = path.join(repoDir, ".git");
  for (const name of readdirSync(root)) {
    if (name.startsWith("sharedindex.")) {
      out.set(name, createHash("sha256").update(readFileSync(path.join(root, name))).digest("hex"));
    }
  }
  return out;
}

/**
 * Split the differences into the one allowed kind and everything else. Allowed: the entry
 * `sharedindex.<sha>` exists before and after, has the same size and the same bytes, only its
 * mtime moved, AND the index points to it (the raw 20-byte id occurs in the index bytes).
 * Anything else, including a new, removed or resized sharedindex file, is a failure.
 */
export function splitAllowed(
  before: Map<string, string>,
  after: Map<string, string>,
  hashesBefore: Map<string, string>,
  hashesAfter: Map<string, string>,
  indexBytes: Buffer | null,
): { rest: string[]; allowed: string[] } {
  const rest: string[] = [];
  const allowed: string[] = [];
  for (const change of diffListings(before, after)) {
    const m = /^changed (sharedindex\.([0-9a-f]{40})) \((\S+) -> (\S+)\)$/.exec(change);
    const ok =
      m !== null &&
      indexBytes !== null &&
      indexBytes.includes(Buffer.from(m[2]!, "hex")) &&
      m[3]!.split(":")[0] === m[4]!.split(":")[0] && // same size
      hashesBefore.get(m[1]!) === hashesAfter.get(m[1]!); // same bytes
    (ok ? allowed : rest).push(change);
  }
  return { rest, allowed };
}

/**
 * Names of everything that happened under `.git` until `stop()`. Used to see whether a lock
 * file was ever created, even if it is gone at the end. Run the reads asynchronously so the
 * watcher's events are delivered while they run.
 */
export function watchGit(repoDir: string): { stop(): Promise<string[]> } {
  const events = new Set<string>();
  const w: FSWatcher = watch(path.join(repoDir, ".git"), { recursive: true }, (_type, name) => {
    if (name) events.add(String(name).replace(/\\/g, "/"));
  });
  return {
    async stop() {
      await new Promise((r) => setTimeout(r, 150));
      w.close();
      return [...events].sort();
    },
  };
}

export interface GitDirObservation {
  /** Differences under `.git` that are NOT the allowed split-index mtime change. */
  rest: string[];
  /** The allowed change. */
  allowed: string[];
  /** Any `*.lock` name seen under `.git` while `run` was running. */
  lockEvents: string[];
  indexBytesSame: boolean;
}

/** Run `run`, then compare `.git` before and after with the sharedindex allowance. */
export async function observeGitDir(
  repoDir: string,
  run: () => Promise<void>,
): Promise<GitDirObservation> {
  const indexFile = path.join(repoDir, ".git", "index");
  const before = listGit(repoDir);
  const hashesBefore = sharedIndexHashes(repoDir);
  const indexBefore = existsSync(indexFile) ? readFileSync(indexFile) : null;
  const watcher = watchGit(repoDir);
  let runError: unknown = null;
  let ran = false;
  try {
    await run();
    ran = true;
  } catch (error) {
    runError = error;
  }
  const events = await watcher.stop();
  if (!ran) throw runError;
  const after = listGit(repoDir);
  const indexAfter = existsSync(indexFile) ? readFileSync(indexFile) : null;
  const split = splitAllowed(before, after, hashesBefore, sharedIndexHashes(repoDir), indexBefore);
  return {
    ...split,
    lockEvents: events.filter((e) => e.endsWith(".lock")),
    indexBytesSame:
      indexBefore === null || indexAfter === null
        ? indexBefore === indexAfter
        : indexBefore.equals(indexAfter),
  };
}
