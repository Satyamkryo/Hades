import { z } from "zod";
import { makeNonCodeMatcher, makeTestFileMatcher, selectFiles } from "../classify/files.js";
import { DEFAULT_OPTIONS } from "../config.js";
import { HadesConfigError } from "../errors.js";
import { runGit } from "../git/exec.js";
import { existingCommits } from "../git/verify-shas.js";
import { validateRepo } from "../repo/validate.js";
import type { CandidateRule } from "../report/types.js";
import { selectCandidates } from "./candidates.js";
import { scanCommits } from "./scan.js";

export interface ListCandidatesOptions {
  maxCommits?: number;
  extraTestPatterns?: string[];
  extraNonCodePatterns?: string[];
}

export interface CandidatePreview {
  /** Full 40-char SHA. */
  sha: string;
  message: string;
  matchedRules: CandidateRule[];
  /** Every path the commit changed (repo-relative). */
  files: string[];
  /** Files a Summoning would revert (neither test nor non-code). */
  wouldRevert: string[];
  skippedTests: string[];
  skippedNonCode: string[];
}

export interface CandidateList {
  repo: string;
  headSha: string | null;
  mode: "message" | "diff-review";
  commitsScanned: number;
  candidates: CandidatePreview[];
  warnings: string[];
}

const positiveInt = z.number().int().positive();
const nonEmpty = z.string().trim().min(1);

const listCandidatesSchema = z
  .object({
    maxCommits: positiveInt.default(DEFAULT_OPTIONS.maxCommits),
    extraTestPatterns: z.array(nonEmpty).default([]),
    extraNonCodePatterns: z.array(nonEmpty).default([]),
  })
  .strict();

export interface ResolvedListCandidatesOptions {
  maxCommits: number;
  extraTestPatterns: string[];
  extraNonCodePatterns: string[];
}

/** Validate options and fill defaults. Throws HadesConfigError before any git call. */
export function resolveListCandidatesOptions(
  input: ListCandidatesOptions = {},
): ResolvedListCandidatesOptions {
  const parsed = listCandidatesSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "options"}: ${i.message}`)
      .join("; ");
    throw new HadesConfigError(`Invalid options: ${detail}`);
  }
  return parsed.data;
}

/**
 * Read the files changed by the newest `maxCommits` commits in one git call.
 * `-z` keeps spaces and unicode unquoted; `--no-renames` shows a rename as
 * delete + add so each path is classified on its own. Records start with
 * `%x1e` + SHA, then a NUL/newline separator, then NUL-separated paths
 * (verified byte-for-byte: `\x1e<sha>\0\n<path>\0...`). Merge and root commits
 * have no counterpart in `scanCommits` output and are ignored by the caller.
 */
async function readFilesForCommits(
  repo: string,
  maxCommits: number,
  head: string,
): Promise<Map<string, string[]>> {
  const { stdout } = await runGit(repo, [
    "log",
    "-n",
    String(maxCommits),
    "--no-renames",
    "--name-only",
    "-z",
    "--format=%x1e%H",
    head,
  ]);
  const map = new Map<string, string[]>();
  // A boundary is a record separator + 40-hex SHA at the start of the output or
  // right after a NUL/newline, followed by the exact framing (`\0\n`, or `\n`
  // for commits without a file list). Everything else belongs to file names.
  const boundary = /(?:^|(?<=[\0\n]))\x1e([0-9a-f]{40})(\0\n|\n|(?=\x1e|$))/gi;
  const marks = [...stdout.matchAll(boundary)];
  marks.forEach((m, i) => {
    const bodyStart = m.index! + m[0].length;
    const bodyEnd = i + 1 < marks.length ? marks[i + 1]!.index! : stdout.length;
    const files = stdout
      .slice(bodyStart, bodyEnd)
      .split("\0")
      .filter((p) => p.length > 0);
    map.set(m[1]!, files);
  });  return map;
}

/**
 * Preview the fixes a Summoning would try: validate, scan and select
 * Candidates with the engine's candidate rules, and attach the files each
 * Candidate changed. Runs no tests, creates no worktree, needs no LLM and
 * writes no file.
 */
export async function listCandidates(
  repo: string,
  options: ListCandidatesOptions = {},
): Promise<CandidateList> {
  const opts = resolveListCandidatesOptions(options);
  const validated = await validateRepo(repo);
  if (validated.baseSha === undefined) {
    return {
      repo: validated.repo,
      headSha: null,
      mode: "message",
      commitsScanned: 0,
      candidates: [],
      warnings: [],
    };
  }

  const commits = await scanCommits(validated.repo, opts.maxCommits, validated.baseSha);
  const selection = selectCandidates(commits);
  const filesBySha = await readFilesForCommits(validated.repo, opts.maxCommits, validated.baseSha);

  const isTest = makeTestFileMatcher(opts.extraTestPatterns);
  const isNonCode = makeNonCodeMatcher(opts.extraNonCodePatterns);
  const previews: CandidatePreview[] = selection.candidates.map((c) => {
    const files = filesBySha.get(c.sha) ?? [];
    const sel = selectFiles(files, { isTest, isNonCode });
    return {
      sha: c.sha,
      message: c.message,
      matchedRules: [...c.matchedRules],
      files,
      wouldRevert: sel.source,
      skippedTests: sel.skippedTest,
      skippedNonCode: sel.skippedNonCode,
    };
  });

  const warnings: string[] = [];
  const found = await existingCommits(
    validated.repo,
    previews.map((p) => p.sha),
  );
  const kept = previews.filter((p) => {
    if (found.has(p.sha)) return true;
    warnings.push(`Dropped commit ${p.sha} that no longer exists: ${p.message.split("\n", 1)[0] ?? ""}`);
    return false;
  });

  return {
    repo: validated.repo,
    headSha: validated.baseSha,
    mode: selection.mode,
    commitsScanned: commits.length,
    candidates: kept,
    warnings,
  };
}
