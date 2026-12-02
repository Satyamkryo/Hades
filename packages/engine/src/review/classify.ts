import { makeSecretFileMatcher } from "../classify/files.js";
import { omitSecretHunks } from "../classify/secret-hunks.js";
import { normalizeTargetFile } from "../ask/options.js";
import type { DiffFile, RawDiff } from "./diff-parse.js";
import { isLockfile } from "./lockfiles.js";

/** At most this many files keep their hunks in one Judgment (Requirement 8.6). */
export const MAX_DIFF_FILES = 300;
/** At most this many bytes of diff line text are kept in one Judgment (Requirement 8.6). */
export const MAX_DIFF_BYTES = 5 * 1024 * 1024;
/** Listed paths missing from the diff are named in the warning up to this many. */
const MAX_NAMED_MISSING = 20;

/**
 * Secret-file omission, before anything is parsed (Requirement 17.2.1). A record is a Secret file
 * when its path or previous path matches `makeSecretFileMatcher()` (the raw records give exact
 * paths), or, as a second check, when `omitSecretHunks` finds a Secret file in the header of one
 * of its sections. The sections of such a record are dropped here, so its content never reaches
 * the parser, a count, a cache or a prompt. Pure: the input is not changed.
 */
export function markSecretRecords(
  raw: RawDiff,
  isSecret: (path: string) => boolean = makeSecretFileMatcher(),
): RawDiff {
  return {
    records: raw.records.map((record) => {
      const byPath =
        isSecret(record.path) || (record.previousPath !== undefined && isSecret(record.previousPath));
      const byHeader =
        !byPath && record.sections.some((section) => omitSecretHunks(section, isSecret).omitted.length > 0);
      if (!byPath && !byHeader) return record;
      return { ...record, sections: [], secret: true as const };
    }),
  };
}

export interface ClassifyOptions {
  /** `files`: only these paths are kept; a listed Lockfile is judged like any file. */
  only?: readonly string[];
  /** Tests only. Default `MAX_DIFF_FILES`. */
  maxFiles?: number;
  /** Tests only. Default `MAX_DIFF_BYTES`. */
  maxBytes?: number;
}

export interface ClassifyResult {
  files: DiffFile[];
  warnings: string[];
  /** Some diff text was left out because of a limit. */
  incomplete: boolean;
}

function lineBytes(file: DiffFile): number {
  let bytes = 0;
  for (const hunk of file.hunks) for (const line of hunk.lines) bytes += Buffer.byteLength(line.text, "utf8");
  return bytes;
}

/**
 * After parsing and redaction, in brief order:
 *
 * 1. `only` filter: paths are normalised with `normalizeTargetFile` (a bad path throws a
 *    `HadesConfigError`); a file is kept when its `path` or `previousPath` is listed; listed
 *    paths that are not in the diff give one warning (cut to 20 names);
 * 2. Lockfiles (last segment `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`,
 *    `npm-shrinkwrap.json`, `bun.lockb`) keep path, status and counts, get `lockfile: true` and
 *    no hunks, unless listed in `only`;
 * 3. limits, in brief order: at most 300 files keep hunks (a hard stop: every later file with
 *    hunks is omitted) and at most 5 MiB of line text (a file that does not fit is skipped and
 *    later files that still fit keep their hunks). An omitted file gets `diffOmitted: true` and
 *    no hunks. One warning gives the number omitted and the reasons; `incomplete: true`.
 *    Lockfiles without hunks, Secret files, binary files and files without hunks do not count.
 *
 * Pure: the input files are not changed.
 */
export function classifyFiles(files: readonly DiffFile[], opts: ClassifyOptions = {}): ClassifyResult {
  const warnings: string[] = [];
  let kept = [...files];

  const listed = opts.only === undefined ? undefined : [...new Set(opts.only.map((p) => normalizeTargetFile("", p)))];
  if (listed !== undefined) {
    const wanted = new Set(listed);
    const found = new Set<string>();
    kept = kept.filter((file) => {
      const hit = wanted.has(file.path) || (file.previousPath !== undefined && wanted.has(file.previousPath));
      if (hit) {
        if (wanted.has(file.path)) found.add(file.path);
        if (file.previousPath !== undefined && wanted.has(file.previousPath)) found.add(file.previousPath);
      }
      return hit;
    });
    const missing = listed.filter((p) => !found.has(p));
    if (missing.length > 0) {
      const shown = missing.slice(0, MAX_NAMED_MISSING).join(", ");
      const more = missing.length > MAX_NAMED_MISSING ? ` (and ${missing.length - MAX_NAMED_MISSING} more)` : "";
      warnings.push(`files not in the diff: ${shown}${more}`);
    }
  }

  const named = new Set(listed ?? []);
  kept = kept.map((file) => {
    if (!isLockfile(file.path)) return file;
    const isNamed = named.has(file.path) || (file.previousPath !== undefined && named.has(file.previousPath));
    if (isNamed) return file;
    return { ...file, lockfile: true as const, hunks: [] };
  });

  const limited = applyLimits(kept, opts);
  warnings.push(...limited.warnings);
  return { files: limited.files, warnings, incomplete: limited.incomplete };
}

/**
 * Limits only (see `classifyFiles`, step 3): at most 300 files keep hunks (a hard stop) and at
 * most 5 MiB of line text (a file that does not fit is skipped, later files that fit are kept),
 * in the order given. The Judgment calls this after ordering the files by haunted score.
 */
export function applyLimits(
  files: readonly DiffFile[],
  opts: Pick<ClassifyOptions, "maxFiles" | "maxBytes"> = {},
): ClassifyResult {
  const warnings: string[] = [];
  let kept = [...files];
  const maxFiles = opts.maxFiles ?? MAX_DIFF_FILES;
  const maxBytes = opts.maxBytes ?? MAX_DIFF_BYTES;
  let withHunks = 0;
  let bytes = 0;
  let overBytes = 0;
  let singleTooLarge = 0;
  let overCount = 0;
  kept = kept.map((file) => {
    if (file.hunks.length === 0) return file;
    // The 300-file limit is a hard stop: once reached, every later file with hunks is omitted.
    if (withHunks >= maxFiles) {
      overCount += 1;
      return { ...file, hunks: [], diffOmitted: true as const };
    }
    // The byte limit skips only the file that does not fit; later files that still fit are kept.
    // A file larger than the whole budget on its own can never be restored by filtering.
    const size = lineBytes(file);
    if (bytes + size > maxBytes) {
      if (size > maxBytes) singleTooLarge += 1;
      else overBytes += 1;
      return { ...file, hunks: [], diffOmitted: true as const };
    }
    withHunks += 1;
    bytes += size;
    return file;
  });
  const omitted = overBytes + singleTooLarge + overCount;
  if (omitted > 0) {
    const size = maxBytes % (1024 * 1024) === 0 ? `${maxBytes / (1024 * 1024)} MiB` : `${maxBytes} bytes`;
    const why: string[] = [];
    if (singleTooLarge > 0) why.push(`${singleTooLarge} larger than the ${size} limit of diff text`);
    if (overBytes > 0) why.push(`${overBytes} too large to fit the ${size} limit of diff text`);
    if (overCount > 0) why.push(`${overCount} past the ${maxFiles}-file limit`);
    const head = `${omitted} ${omitted === 1 ? "file has" : "files have"} no diff shown (${why.join("; ")})`;
    if (singleTooLarge > 0 && overBytes === 0 && overCount === 0) {
      warnings.push(`${head}; reduce the diff for ${singleTooLarge === 1 ? "that file" : "those files"} to judge ${singleTooLarge === 1 ? "it" : "them"}`);
    } else if (singleTooLarge > 0) {
      warnings.push(
        `${head}; name them in files to judge them, but reduce the diff for files larger than the limit`,
      );
    } else {
      warnings.push(`${head}; name them in files to judge them`);
    }
  }
  return { files: kept, warnings, incomplete: omitted > 0 };
}
