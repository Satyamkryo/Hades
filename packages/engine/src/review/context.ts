import { makeSecretFileMatcher, makeTestFileMatcher } from "../classify/files.js";
import { HadesAbortError } from "../errors.js";
import { existingCommits } from "../git/verify-shas.js";
import { readEscapedSouls } from "../haunted/escaped.js";
import { rankHaunted } from "../haunted/rank-haunted.js";
import { rankRelatedTests } from "../summon/test-context.js";
import type { DiffFile } from "./diff-parse.js";
import { reviewGit } from "./git-read.js";
import { JudgmentParseError } from "./diff-parse.js";

/** One Escaped soul behind a changed file: a bug fix whose undoing the tests did not catch. */
export interface EscapedSoulRef {
  sha: string;
  /** Subject line of the fix commit. Untrusted text. */
  subject: string;
  /** File name of the Underworld report it comes from. */
  report: string;
}

/** What Hades knows about one changed file besides its diff (Requirements 7.5, 7.6, 7.8). */
export interface FileContext {
  score: number;
  fixes: number;
  reverts: number;
  escapedSouls: EscapedSoulRef[];
  /** Up to 5 related Test files. */
  relatedTests: string[];
}

export interface ContextResult {
  /** Changed files in brief order (Requirement 7.7). */
  ordered: DiffFile[];
  /** By the file's New-side path. */
  byPath: Map<string, FileContext>;
  /** File name of the Underworld report the Escaped souls come from, if any. */
  report?: string;
  warnings: string[];
}

export interface ContextOptions {
  /** Every path in the New side's tree (the Target's one `ls-tree`). */
  treeFiles: readonly string[];
  hadesHome?: string;
  signal?: AbortSignal;
}

const codePointOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HadesAbortError();
}

/** Subjects of commits already known to exist: one `git log --no-walk` call, none for no SHAs. */
async function readSubjects(
  repo: string,
  shas: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Map<string, string>> {
  const subjects = new Map<string, string>();
  if (shas.length === 0) return subjects;
  const out = await reviewGit(
    repo,
    ["log", "--no-walk=unsorted", "-z", "--no-color", "--format=%H%x00%s", "--end-of-options", ...shas],
    signal ? { signal } : {},
  );
  const tokens = out.stdout.split("\0");
  if (tokens.length % 2 === 1 && tokens[tokens.length - 1] === "") tokens.pop();
  if (tokens.length % 2 !== 0) throw new JudgmentParseError("could not read the git log");
  for (let i = 0; i < tokens.length; i += 2) subjects.set(tokens[i]!, tokens[i + 1]!);
  return subjects;
}

/**
 * Haunted scores, Escaped souls and related Test files for the changed files, and the brief
 * order (Requirements 7.5 to 7.8). Git calls: one `rankHaunted` (its own calls), one SHA check
 * and one subjects call for the Escaped souls (the latter two only when a changed file has any),
 * and none for the related tests, which come from the Target's `treeFiles`.
 *
 * - a renamed or copied file uses the better of its two paths for its score and Escaped souls;
 * - order: score (highest first), then changed lines (additions plus deletions, highest first),
 *   then path in code-point order;
 * - related tests: the tree's Test files that are not Secret files, plus untracked Test files,
 *   ranked with the same rules as Summoning; a file is never its own related test.
 */
export async function readContext(
  repo: string,
  files: readonly DiffFile[],
  opts: ContextOptions,
): Promise<ContextResult> {
  const { signal } = opts;
  const homeDeps = opts.hadesHome !== undefined ? { hadesHome: opts.hadesHome } : {};
  const warnings = new Set<string>();

  throwIfAborted(signal);
  const haunted = await rankHaunted(repo, { top: 10_000 }, homeDeps);
  for (const w of haunted.warnings) warnings.add(w);
  const hauntedByPath = new Map(haunted.files.map((f) => [f.path, f]));

  throwIfAborted(signal);
  const escaped = await readEscapedSouls(repo, opts.hadesHome);
  for (const w of escaped.warnings) warnings.add(w);

  const namesOf = (file: DiffFile): string[] =>
    file.previousPath !== undefined && file.previousPath !== file.path ? [file.path, file.previousPath] : [file.path];

  const claimed = new Set<string>();
  for (const file of files) for (const name of namesOf(file)) for (const sha of escaped.byFile.get(name) ?? []) claimed.add(sha);
  const real = await existingCommits(repo, claimed);
  const missing = [...claimed].filter((sha) => !real.has(sha));
  if (missing.length > 0) {
    warnings.add(`dropped ${missing.length} Escaped ${missing.length === 1 ? "soul" : "souls"} whose commit is not in the Repo`);
  }
  const subjects = await readSubjects(repo, [...real], signal);

  const isSecret = makeSecretFileMatcher();
  const isTest = makeTestFileMatcher();
  const tests = new Set<string>();
  for (const p of opts.treeFiles) if (isTest(p) && !isSecret(p)) tests.add(p);
  for (const file of files) {
    if (file.untracked === true && file.secretOmitted !== true && isTest(file.path)) tests.add(file.path);
  }
  const testList = [...tests];

  const byPath = new Map<string, FileContext>();
  for (const file of files) {
    const entries = namesOf(file).map((name) => hauntedByPath.get(name));
    const best = entries.reduce<(typeof entries)[number]>(
      (a, b) => (b !== undefined && (a === undefined || b.score > a.score) ? b : a),
      undefined,
    );
    const souls: EscapedSoulRef[] = [];
    const seen = new Set<string>();
    for (const name of namesOf(file)) {
      for (const sha of escaped.byFile.get(name) ?? []) {
        if (!real.has(sha) || seen.has(sha)) continue;
        seen.add(sha);
        souls.push({ sha, subject: subjects.get(sha) ?? "", report: escaped.report ?? "" });
      }
    }
    byPath.set(file.path, {
      score: best?.score ?? 0,
      fixes: best?.fixes ?? 0,
      reverts: best?.reverts ?? 0,
      escapedSouls: souls,
      relatedTests: rankRelatedTests(testList.filter((t) => t !== file.path), [file.path]),
    });
  }

  const ordered = [...files].sort((a, b) => {
    const sa = byPath.get(a.path)!.score;
    const sb = byPath.get(b.path)!.score;
    return (
      sb - sa ||
      b.additions + b.deletions - (a.additions + a.deletions) ||
      codePointOrder(a.path, b.path)
    );
  });

  const result: ContextResult = { ordered, byPath, warnings: [...warnings] };
  if (escaped.report !== undefined) result.report = escaped.report;
  return result;
}
