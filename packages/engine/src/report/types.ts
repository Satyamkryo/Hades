import type { ResolvedOptions } from "../config.js";

export type CandidateRule = "keyword" | "closing-issue" | "revert" | "diff-review";

export type SummonLabel = "escaped" | "buried" | "lost";

export type LostReason =
  | "revert did not apply"
  | "timeout"
  | "dependency setup failed"
  | "no source files to revert"
  | "fix changes dependencies"
  | "flaky tests"
  | "test command failed to start"
  | "parent commit not available"
  | `internal error: ${string}`;

export interface SummonEntry {
  /** Full 40-char SHA. */
  sha: string;
  message: string;
  matchedRules: CandidateRule[];
  llmReason: string;
  filesReverted: string[];
  label: SummonLabel;
  lostReason?: LostReason;
  testOutputExcerpt: string;
  durationMs: number;
  /** 1 + reruns performed (1 when reruns are disabled). */
  runs: number;
  cleanupWarning?: string;
  /** Escaped entries only: what a test for this fix needs to know. Never contains test output. */
  testContext?: TestContext;
  /** Escaped entries only, when written. Shown in the report, never added to the Repo. */
  suggestedTest?: SuggestedTest;
}
/** Facts about one Escaped soul that a test author needs. Untrusted data from the repo. */
export interface TestContext {
  sha: string;
  /** Commit message (untrusted). */
  message: string;
  filesReverted: string[];
  /** Fix diff of the reverted files only, Secret-file hunks omitted, at most `excerptChars`. */
  fixDiff: string;
  fixDiffTruncated: boolean;
  /** From the redacted options. */
  testCommand: string;
  /** Existing Test files related to the reverted files, at most 5. */
  relatedTests: string[];
}
/** A test written by the LLM for an Escaped soul. Stored in the report only. */
export interface SuggestedTest {
  /** Repo-relative path the test would have. */
  path: string;
  code: string;
  explanation: string;
  added: false;
  verification: "not-run";
  verificationReason?: string;
}

/** Confirmed fix in a repo with no test suite. */
export interface UnguardedFix {
  /** Full 40-char SHA. */
  sha: string;
  message: string;
  matchedRules: CandidateRule[];
  llmReason: string;
  /** Every path the fix changed, unclassified. */
  files: string[];
}

export interface CommitNote {
  sha: string;
  message: string;
  reason: string;
}

export interface ReportTotals {
  // From the scan, confirm and cleanup phases.
  commitsScanned: number;
  candidates: number;
  rejectedByLlm: number;
  llmErrors: number;
  unchecked: number;
  /** 0 until optional stale cleanup exists. */
  staleCleaned: number;
  /** Candidates left out because only test or non-code files changed; absent in older reports. */
  skippedNothingToRevert?: number;
  // Derived from entries.
  processed: number;
  escaped: number;
  buried: number;
  lost: number;
  // Derived from the unguarded list.
  unguarded: number;
}

export interface UnderworldReport {
  status: "ok" | "baseline-failed" | "no-tests";
  repo: string;
  baseSha: string;
  /** How the summoned fixes were chosen: host SHAs, message rules, or the engine LLM. */
  confirmation: "host" | "rules" | "llm";
  /** Redacted. */
  options: ResolvedOptions;
  deps: { method: "link" | "install" | "none"; workspace: boolean };
  warnings: string[];
  baseline?: {
    passed: boolean;
    reason?: string;
    excerpt: string;
    worktreePath?: string;
    cleanupWarning?: string;
    cleanupError?: string;
  };
  /** Always empty for no-tests. */
  entries: SummonEntry[];
  /** Only filled for no-tests. */
  unguarded: UnguardedFix[];
  /** LLM said: not a bug fix. */
  rejected: CommitNote[];
  /** LLM request failed or response invalid. */
  llmErrors: CommitNote[];
  totals: ReportTotals;
  /** SHAs removed by verification (expected empty). */
  droppedUnverified: string[];
}
