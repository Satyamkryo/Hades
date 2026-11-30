import { z } from "zod";
import { makeNonCodeMatcher, makeTestFileMatcher, selectFiles } from "../classify/files.js";
import { DEFAULT_OPTIONS } from "../config.js";
import { HadesConfigError } from "../errors.js";
import { existingCommits } from "../git/verify-shas.js";
import { validateRepo } from "../repo/validate.js";
import type { CandidateRule } from "../report/types.js";
import { selectCandidates } from "./candidates.js";
import { readFilesForCommits } from "./commit-files.js";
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
  /** True when `wouldRevert` is empty: only test or non-code files changed. */
  nothingToRevert: boolean;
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
  const warnings: string[] = [];
  const previews: CandidatePreview[] = [];
  for (const c of selection.candidates) {
    const files = filesBySha.get(c.sha);
    if (files === undefined) {
      // Never treat an unknown file list as empty: that would claim "nothing to revert".
      warnings.push(`Dropped commit ${c.sha}: its changed files could not be read`);
      continue;
    }
    const sel = selectFiles(files, { isTest, isNonCode });
    previews.push({
      sha: c.sha,
      message: c.message,
      matchedRules: [...c.matchedRules],
      files,
      wouldRevert: sel.source,
      nothingToRevert: sel.source.length === 0,
      skippedTests: sel.skippedTest,
      skippedNonCode: sel.skippedNonCode,
    });

  }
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
