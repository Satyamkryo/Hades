import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { makeSecretFileMatcher } from "../classify/files.js";
import { HadesAbortError } from "../errors.js";
import { canonicalForComparison, isInside } from "../home/inside.js";
import { reviewGit, reviewGitBuffer, withIndexCopy } from "../review/git-read.js";
import { isLockfile } from "../review/lockfiles.js";
import type { SkipReason } from "./types.js";

/** Files larger than this are skipped (`tooLarge`). */
export const MAX_SCAN_BYTES = 2 * 1024 * 1024;
/** A NUL byte in this many leading bytes marks a file as binary (git's own rule). */
const BINARY_PROBE_BYTES = 8000;
/** `cat-file --batch` calls hold blobs totalling at most this many bytes each. */
export const BATCH_BYTES = 48 * 1024 * 1024;

/** One `ls-tree -r -l` entry. */
export interface TreeEntry {
  mode: string;
  type: string;
  blob: string;
  size: number | null;
  path: string;
}

/** One `ls-files -s` entry. */
export interface IndexEntry {
  mode: string;
  blob: string;
  stage: number;
  path: string;
}

/**
 * List the New-side tree (`ls-tree -r -z -l --full-tree`), one fixed git
 * call. Parses `<mode> <type> <blob> <size>\t<path>\0` records.
 */
export async function listTree(repo: string, rev: string, signal?: AbortSignal): Promise<TreeEntry[]> {
  if (signal?.aborted) throw new HadesAbortError();
  const out = await reviewGit(repo, ["ls-tree", "-r", "-z", "-l", "--full-tree", rev], { signal });
  const entries: TreeEntry[] = [];
  for (const record of out.stdout.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const left = record.slice(0, tab).trim().split(/\s+/);
    const relPath = record.slice(tab + 1);
    if (left.length < 4 || relPath === "") continue;
    const [mode, type, blob, sizeStr] = left as [string, string, string, string];
    entries.push({
      mode: mode ?? "",
      type: type ?? "",
      blob: blob ?? "",
      size: sizeStr === "-" ? null : Number.parseInt(sizeStr ?? "", 10),
      path: relPath,
    });
  }
  return entries;
}

/**
 * List the index (`ls-files -s -z`) plus blob sizes (`cat-file
 * --batch-check`), in `withIndexCopy`, two fixed git calls. Parses
 * `<mode> <blob> <stage>\t<path>\0` records.
 */
export async function listIndex(
  repo: string,
  signal?: AbortSignal,
): Promise<{ entries: IndexEntry[]; sizes: Map<string, number> }> {
  if (signal?.aborted) throw new HadesAbortError();
  return withIndexCopy(repo, async (indexFile) => {
    const opts = indexFile === undefined ? {} : { indexFile };
    const listed = await reviewGit(repo, ["ls-files", "-s", "-z"], { ...opts, signal });
    const entries: IndexEntry[] = [];
    for (const record of listed.stdout.split("\0")) {
      if (record === "") continue;
      const tab = record.indexOf("\t");
      if (tab === -1) continue;
      const left = record.slice(0, tab).split(" ");
      const relPath = record.slice(tab + 1);
      if (left.length < 3 || relPath === "") continue;
      entries.push({
        mode: left[0] ?? "",
        blob: left[1] ?? "",
        stage: Number.parseInt(left[2] ?? "0", 10),
        path: relPath,
      });
    }
    const sizes = new Map<string, number>();
    if (entries.length > 0) {
      const checked = await reviewGit(repo, ["cat-file", "--batch-check"], {
        ...opts,
        signal,
        input: entries.map((e) => `${e.blob}\n`).join(""),
      });
      for (const line of checked.stdout.split("\n")) {
        const parts = line.split(" ");
        if (parts.length >= 3 && parts[1] === "blob") {
          sizes.set(parts[0] ?? "", Number.parseInt(parts[2] ?? "", 10));
        }
      }
    }
    return { entries, sizes };
  });
}

/**
 * Read blobs by id (`cat-file --batch`), in chunks totalling at most 48 MiB
 * of blob bytes each so every output stays under the git runner buffer.
 * Output is parsed by byte counts. A `missing` blob is skipped.
 */
export async function readBlobs(
  repo: string,
  blobs: { id: string; size: number }[],
  opts: { indexFile?: string; signal?: AbortSignal } = {},
): Promise<{ contents: Map<string, Buffer>; missing: string[] }> {
  const contents = new Map<string, Buffer>();
  const missing: string[] = [];
  const chunks: { id: string; size: number }[][] = [];
  let current: { id: string; size: number }[] = [];
  let currentBytes = 0;
  for (const blob of blobs) {
    if (current.length > 0 && currentBytes + blob.size > BATCH_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(blob);
    currentBytes += blob.size;
  }
  if (current.length > 0) chunks.push(current);
  for (const chunk of chunks) {
    if (opts.signal?.aborted) throw new HadesAbortError();
    const out = await reviewGitBuffer(repo, ["cat-file", "--batch"], {
      ...(opts.indexFile === undefined ? {} : { indexFile: opts.indexFile }),
      signal: opts.signal,
      input: chunk.map((b) => `${b.id}\n`).join(""),
    });
    parseBatchOutput(out.stdout, chunk, contents, missing);
  }
  return { contents, missing };
}

function parseBatchOutput(
  output: Buffer,
  chunk: { id: string; size: number }[],
  contents: Map<string, Buffer>,
  missing: string[],
): void {
  let offset = 0;
  for (const blob of chunk) {
    const nl = output.indexOf(0x0a, offset);
    if (nl === -1) {
      missing.push(blob.id);
      continue;
    }
    const header = output.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) {
      missing.push(blob.id);
      continue;
    }
    const size = Number.parseInt(header.split(" ")[2] ?? "", 10);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) {
      missing.push(blob.id);
      continue;
    }
    contents.set(blob.id, output.subarray(offset, offset + size));
    offset += size;
    // Each object is followed by one newline.
    if (output[offset] === 0x0a) offset += 1;
  }
}

export type WorktreeRead =
  | { ok: true; content: Buffer }
  | { ok: false; reason: SkipReason };

/**
 * Read one working-tree file with the `untracked.ts` rules: `lstat` (a link
 * is `symlink`, never followed), size from `lstat` (> 2 MiB `tooLarge`), the
 * real path of the parent folder inside the Repo root (`outsidePath`),
 * Secret files never opened, then `readFile` as a Buffer.
 */
export async function readWorktreeFile(
  repoRoot: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<WorktreeRead> {
  if (signal?.aborted) throw new HadesAbortError();
  if (makeSecretFileMatcher()(relPath)) return { ok: false, reason: "secretFile" };
  const absolute = path.join(repoRoot, ...relPath.split("/"));
  let stat;
  try {
    stat = await lstat(absolute);
  } catch {
    return { ok: false, reason: "secretFileNotInPlace" };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
  if (!stat.isFile()) return { ok: false, reason: "binary" };
  const root = canonicalForComparison(repoRoot);
  let real: string;
  try {
    real = canonicalForComparison(await realpath(absolute));
  } catch {
    return { ok: false, reason: "secretFileNotInPlace" };
  }
  if (!isInside(root, real)) return { ok: false, reason: "outsidePath" };
  if (stat.size > MAX_SCAN_BYTES) return { ok: false, reason: "tooLarge" };
  let content: Buffer;
  try {
    content = await readFile(absolute);
  } catch {
    return { ok: false, reason: "secretFileNotInPlace" };
  }
  return { ok: true, content };
}

/** Whether content is binary: a NUL byte in the first 8,000 bytes. */
export function isBinaryContent(content: Buffer, filePath: string): boolean {
  if (isLockfile(filePath)) return false;
  return content.subarray(0, BINARY_PROBE_BYTES).includes(0);
}
