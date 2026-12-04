import { lstat, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { throwIfAborted } from "../abort.js";
import { canonicalForComparison, isInside } from "../home/inside.js";
import { reviewGit, withIndexCopy } from "../review/git-read.js";
import type { SkipReason } from "./types.js";

/** At most this many Secret files are scanned in place per Warding, in path order. */
export const MAX_SECRET_FILES = 20;
/** Secret files larger than this are never scanned in place. */
export const MAX_SECRET_BYTES = 2 * 1024 * 1024;

/** A Secret file from the scan plan with its expected New-side blob (absent for `uncommitted`). */
export interface SecretFileCandidate {
  path: string;
  blob?: string;
}

/** A Secret file eligible for an in-place gitleaks run (content never read). */
export interface EligibleSecretFile {
  path: string;
  abs: string;
}

export interface SecretFileCheck {
  eligible: EligibleSecretFile[];
  skipped: Partial<Record<SkipReason, number>>;
  warnings: string[];
}

/**
 * Check in-place eligibility for Secret files, in path order, at most 20
 * (Requirement 12). `lstat` only, never opening the file:
 *
 * 1. a link → `symlink`; missing → `secretFileNotInPlace`; larger than
 *    2 MiB → `tooLarge`; the real path of its parent folder outside the Repo
 *    root → `outsidePath`.
 * 2. Except for `uncommitted`: only a regular file that is small enough and
 *    stays inside the Repo is hashed at all (lstat, size and realpath checked
 *    before git runs, then re-verified below when counting the skip);
 *    `git hash-object --path=<path>` in `withIndexCopy`, without `-w` (git
 *    computes the blob id without Hades reading the file; omitting `-w` or
 *    copying the index alone does not prevent external clean-filter execution,
 *    so files with a custom `filter` attribute are excluded first via
 *    `git check-attr` and never hashed. Files without a custom filter only
 *    apply built-in line-ending handling, so a CRLF checkout still matches its
 *    blob. A mismatch fails closed as `secretFileNotInPlace`).
 *
 * The spike showed gitleaks ignores a `.gitleaks.toml` beside a single-file
 * target, so no scanner-config skip is needed here.
 */
export async function checkSecretFiles(
  repo: string,
  candidates: SecretFileCandidate[],
  opts: { uncommitted: boolean; signal?: AbortSignal },
): Promise<SecretFileCheck> {
  const ordered = [...candidates].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const eligible: EligibleSecretFile[] = [];
  const skipped: Partial<Record<SkipReason, number>> = {};
  const warnings: string[] = [];
  const skip = (reason: SkipReason): void => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };

  const checkable = ordered.slice(0, MAX_SECRET_FILES);
  if (ordered.length > MAX_SECRET_FILES) {
    skipped["limit"] = ordered.length - MAX_SECRET_FILES;
    warnings.push(
      `at most ${MAX_SECRET_FILES} Secret files are scanned in place; the rest was skipped`,
    );
  }

  const hashIds = new Map<string, string>();
  const filteredOut = new Set<string>();
  const root = canonicalForComparison(repo);
  if (!opts.uncommitted && checkable.length > 0) {
    await withIndexCopy(repo, async (indexFile) => {
      const indexOpts = indexFile === undefined ? {} : { indexFile };
      for (const candidate of checkable) {
        throwIfAborted(opts.signal);
        const abs = path.join(repo, ...candidate.path.split("/"));
        // Never let git open the file: only a regular file that is small
        // enough and stays inside the Repo is hashed at all (lstat, size and
        // containment are re-verified below when counting the skip).
        let pre: Stats;
        try {
          pre = await lstat(abs);
        } catch {
          continue;
        }
        if (pre.isSymbolicLink() || !pre.isFile()) continue;
        if (pre.size > MAX_SECRET_BYTES) continue;
        try {
          if (!isInside(root, canonicalForComparison(await realpath(path.dirname(abs))))) continue;
        } catch {
          continue;
        }
        // Never execute external clean filters: exclude files with a custom
        // `filter` attribute before hashing. `check-attr` only reads
        // attributes, it never runs filters.
        try {
          const attr = await reviewGit(repo, ["check-attr", "filter", "--", candidate.path], {
            ...indexOpts,
            signal: opts.signal,
          });
          const value = attr.stdout.trim().split(":").pop()?.trim() ?? "";
          if (value !== "" && value !== "unspecified" && value !== "unset") {
            filteredOut.add(candidate.path);
            continue;
          }
        } catch {
          filteredOut.add(candidate.path);
          continue;
        }
        let out: string;
        try {
          const result = await reviewGit(
            repo,
            ["hash-object", `--path=${candidate.path}`, "--", abs],
            { ...indexOpts, signal: opts.signal },
          );
          out = result.stdout.trim();
        } catch {
          continue;
        }
        hashIds.set(candidate.path, out);
      }
    });
  }

  for (const candidate of checkable) {
    throwIfAborted(opts.signal);
    const abs = path.join(repo, ...candidate.path.split("/"));
    let stat;
    try {
      stat = await lstat(abs);
    } catch {
      skip("secretFileNotInPlace");
      continue;
    }
    if (stat.isSymbolicLink()) {
      skip("symlink");
      continue;
    }
    if (stat.size > MAX_SECRET_BYTES) {
      skip("tooLarge");
      continue;
    }
    let parentReal: string;
    try {
      parentReal = canonicalForComparison(await realpath(path.dirname(abs)));
    } catch {
      skip("secretFileNotInPlace");
      continue;
    }
    if (!isInside(root, parentReal)) {
      skip("outsidePath");
      continue;
    }
    if (!opts.uncommitted) {
      if (filteredOut.has(candidate.path)) {
        skip("secretFileNotInPlace");
        continue;
      }
      const blob = candidate.blob;
      const hashed = hashIds.get(candidate.path);
      if (blob === undefined || hashed === undefined || hashed !== blob) {
        skip("secretFileNotInPlace");
        continue;
      }
    }
    eligible.push({ path: candidate.path, abs });
  }
  return { eligible, skipped, warnings };
}
