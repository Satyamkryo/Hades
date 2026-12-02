import type { GitHost } from "../hosts/types.js";
import type { LlmClient } from "../llm/types.js";
import type { DiffFile } from "./diff-parse.js";

/** What a Judgment can look at (Requirement 3). */
export type TargetKind =
  | "uncommitted"
  | "staged"
  | "commit"
  | "range"
  | "branch"
  | "unpushed"
  | "pushed"
  | "pr";

/**
 * The `target` input, one shape per kind. User-given strings (`rev`, `from`, `to`, `branch`,
 * `base`) are untrusted until resolved to a commit with the end-of-options marker.
 */
export type TargetInput =
  | { kind: "uncommitted" }
  | { kind: "staged" }
  | { kind: "commit"; rev: string }
  | { kind: "range"; from: string; to: string }
  | { kind: "branch"; branch: string; base?: string }
  | { kind: "unpushed" }
  | { kind: "pushed"; count?: number }
  | { kind: "pr"; number?: number; url?: string };

/** The Target after resolution (Requirement 3.10). Part of the brief and the verdict. */
export interface ResolvedTarget {
  kind: TargetKind;
  /** Base side: a full commit SHA, or the empty tree id. */
  baseSide: string;
  /** New side: a full commit SHA, or `working-tree` or `index`. */
  newSide: string | "working-tree" | "index";
  /** The base or Upstream ref used (branch, unpushed, pushed). */
  baseRef?: string;
  /** `unpushed` without an Upstream compared with the Default branch. */
  fallback?: "default-branch";
  /** A `commit` Target with more than one parent, diffed against its first parent. */
  mergeCommit?: true;
  /** The pull request number (`pr`). */
  pr?: number;
}

/** Input to `judge`: a new Judgment (`target`) or a later page (`judgmentId`). */
export interface JudgeInput {
  target?: TargetInput;
  files?: string[];
  page?: number;
  judgmentId?: string;
}

/** Progress events of a new Judgment. Paths are names, never content. */
export type JudgmentProgressEvent =
  | { phase: "target"; kind: TargetKind }
  | { phase: "diff"; files: number }
  | { phase: "context" }
  | { phase: "history"; index: number; total: number; file: string }
  | { phase: "pages"; pageCount: number }
  | { phase: "done" };

export interface JudgeDeps {
  signal?: AbortSignal;
  /** Tests only: the Hades home folder instead of `~/.hades`. */
  hadesHome?: string;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  host?: GitHost | null;
  llm?: LlmClient | null;
  llmModel?: string;
  onProgress?: (event: JudgmentProgressEvent) => void;
  /** Set by the Server when a Summoning holds its slot for this Repo. */
  summoningRunning?: boolean;
  /** Page size limit in bytes. Default 61,440. */
  maxPageBytes?: number;
}

/** One commit of the commits list (Requirement 3). The subject is untrusted text. */
export interface CommitEntry {
  sha: string;
  subject: string;
}

/** The answer of `readTarget` for every Target except `pr` (see `pull-request.ts`). */
export interface TargetRead {
  target: ResolvedTarget;
  /** Parsed diff, Secret files already omitted; for `uncommitted` the untracked files follow. */
  files: DiffFile[];
  /** At most 200 commits, newest first. Empty for `uncommitted` and `staged`. */
  commits: CommitEntry[];
  /** More than 200 commits exist; the list above stops at 200. */
  moreCommits: boolean;
  /** Every path in the New side's tree (one `ls-tree`), for related tests. */
  treeFiles: string[];
  /** The Base side commit, where history is read as of; absent when the Base side is the empty tree. */
  historyAt?: string;
  warnings: string[];
  /** The diff has no file (Requirement 4.10). */
  empty: boolean;
}