import { lstat, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { makeSecretFileMatcher } from "../classify/files.js";
import { HadesAbortError } from "../errors.js";
import { canonicalForComparison, isInside } from "../home/inside.js";
import type { DiffFile, DiffLine } from "./diff-parse.js";
import { isLockfile } from "./lockfiles.js";

/** An untracked file larger than this is listed with its size and not read. */
export const UNTRACKED_MAX_BYTES = 1024 * 1024;
/** A NUL byte in this many leading bytes marks a file as binary. */
const BINARY_PROBE_BYTES = 8000;

export interface UntrackedOptions {
  /** Repo-relative, `/`-separated paths named in `files`: a named Lockfile is read like any file. */
  named?: Iterable<string>;
  signal?: AbortSignal;
}

export interface UntrackedResult {
  files: DiffFile[];
  warnings: string[];
}

/** A path from `ls-files` is repo-relative with `/` separators: nothing that leaves the Repo. */
function isSafeRelative(rel: string): boolean {
  if (rel === "" || rel.includes("\0") || rel.includes("\\")) return false;
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return false;
  return !rel.split("/").some((segment) => segment === ".." || segment === "");
}

function entry(file: string, extra: Partial<DiffFile> = {}): DiffFile {
  return { path: file, status: "added", additions: 0, deletions: 0, hunks: [], untracked: true, ...extra };
}

/** One synthetic hunk `@@ -0,0 +1,<n> @@`, every line added. */
function textFile(file: string, content: string): DiffFile {
  const endsWithNewline = content.endsWith("\n");
  const rawLines = content.split("\n");
  if (endsWithNewline) rawLines.pop();
  if (content === "") return entry(file);
  let crlf = false;
  const lines: DiffLine[] = rawLines.map((raw, i) => {
    let text = raw;
    if (text.endsWith("\r")) {
      text = text.slice(0, -1);
      crlf = true;
    }
    return { kind: "added", text, new: i + 1 };
  });
  const result = entry(file, {
    additions: lines.length,
    hunks: [
      {
        baseStart: 0,
        baseLines: 0,
        newStart: 1,
        newLines: lines.length,
        section: "",
        lines,
        ...(endsWithNewline ? {} : { noNewlineAtEnd: { new: true as const } }),
      },
    ],
  });
  if (crlf) result.crlf = true;
  return result;
}

/**
 * Show the untracked files that `ls-files --others --exclude-standard` listed as added files
 * (Requirement 4.4). For each path, in order:
 *
 * 1. a path that could leave the Repo is skipped with a warning, with no file access;
 * 2. a Secret file is listed (`secretOmitted`) and never touched, not even with `lstat`;
 * 3. a Lockfile not named in `files` is listed (`lockfile`, counts unknown) and never touched;
 * 4. `lstat`: a symbolic link is listed with its target path and never followed; anything that
 *    is not a regular file (a nested repo folder, a pipe) is skipped with a warning;
 * 5. the real path must be inside the Repo (links in folders), else skipped with a warning;
 * 6. larger than 1 MiB: listed with its size (`tooLarge`); a NUL in the first 8,000 bytes:
 *    listed as `binary`; otherwise one synthetic hunk of added lines.
 *
 * Files are read one after the other, with an abort check before each one. No file outside the
 * listing is opened.
 */
export async function readUntracked(
  repoRoot: string,
  paths: readonly string[],
  opts: UntrackedOptions = {},
): Promise<UntrackedResult> {
  const named = new Set(opts.named ?? []);
  const isSecret = makeSecretFileMatcher();
  const root = canonicalForComparison(repoRoot);
  const files: DiffFile[] = [];
  const warnings: string[] = [];
  // A function, so the compiler does not remember an earlier "not aborted" across awaits.
  const aborted = (): boolean => opts.signal?.aborted === true;

  for (const rel of paths) {
    if (aborted()) throw new HadesAbortError();
    if (rel.endsWith("/") && isSafeRelative(rel.slice(0, -1))) {
      // `ls-files --others` lists a folder that holds another git repository with a trailing "/".
      warnings.push(`${rel} is a nested git repository and was not read`);
      continue;
    }
    if (!isSafeRelative(rel)) {
      warnings.push("an untracked path outside the Repo was skipped");
      continue;
    }
    if (isSecret(rel)) {
      files.push(entry(rel, { secretOmitted: true }));
      continue;
    }
    if (isLockfile(rel) && !named.has(rel)) {
      files.push(entry(rel, { lockfile: true, countsUnknown: true }));
      continue;
    }

    const absolute = path.join(repoRoot, ...rel.split("/"));
    try {
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink()) {
        files.push(entry(rel, { symlink: { target: await readlink(absolute) } }));
        continue;
      }
      if (!stat.isFile()) {
        warnings.push(`${rel} is not a regular file and was not read`);
        continue;
      }
      const real = canonicalForComparison(await realpath(absolute));
      if (!isInside(root, real)) {
        warnings.push(`${rel} resolves outside the Repo and was not read`);
        continue;
      }
      if (stat.size > UNTRACKED_MAX_BYTES) {
        files.push(entry(rel, { tooLarge: { bytes: stat.size } }));
        continue;
      }
      // Read at most one byte past the limit so a large file is never buffered.
      // The path is re-validated after opening: a parent link swapped between the
      // `realpath` check and the `open` would otherwise read outside the Repo. The
      // handle's own stat must also match the pre-open `lstat` (same file).
      const handle = await open(absolute, "r");
      let buffer: Buffer;
      try {
        const [fresh, opened] = await Promise.all([realpath(absolute), handle.stat()]);
        if (!isInside(root, canonicalForComparison(fresh))) {
          warnings.push(`${rel} resolves outside the Repo and was not read`);
          continue;
        }
        if (opened.ino !== stat.ino || opened.dev !== stat.dev) {
          warnings.push(`${rel} changed while being read and was skipped`);
          continue;
        }
        if (opened.size > UNTRACKED_MAX_BYTES) {
          files.push(entry(rel, { tooLarge: { bytes: opened.size } }));
          continue;
        }
        const { bytesRead, buffer: buf } = await handle.read(
          Buffer.alloc(UNTRACKED_MAX_BYTES + 1),
          0,
          UNTRACKED_MAX_BYTES + 1,
          0,
        );
        buffer = buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
      if (buffer.length > UNTRACKED_MAX_BYTES) {
        files.push(entry(rel, { tooLarge: { bytes: stat.size > UNTRACKED_MAX_BYTES ? stat.size : buffer.length } })); // grew while reading
        continue;
      }
      if (buffer.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        files.push(entry(rel, { status: "binary" }));
        continue;
      }
      files.push(textFile(rel, buffer.toString("utf8")));
    } catch (error) {
      if (aborted() || error instanceof HadesAbortError) throw new HadesAbortError();
      warnings.push(`${rel} could not be read and was skipped`);
    }
  }
  return { files, warnings };
}
