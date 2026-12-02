export { resurrect } from "./resurrect.js";
export type { ResurrectOptions, ResurrectDeps, ResolvedOptions, ProgressEvent } from "./config.js";
export type { LlmClient } from "./llm/types.js";
export type {
  UnderworldReport,
  SummonEntry,
  SummonLabel,
  LostReason,
  UnguardedFix,
  CandidateRule,
  CommitNote,
  ReportTotals,
  TestContext,
  SuggestedTest,
} from "./report/types.js";
export { HadesAbortError, HadesConfigError } from "./errors.js";
export { throwIfAborted } from "./abort.js";
export { askHistory } from "./ask/ask-history.js";
export type { AskHistoryOptions, HistoryDeps } from "./ask/ask-history.js";
export type {
  HistoryAnswer,
  HistoryCommit,
  BlameRange,
  Echo,
  EchoConfidence,
  EchoSource,
} from "./ask/types.js";
export type {
  GitHost,
  HostResult,
  HostPull,
  HostIssue,
  HostReviewComment,
  RemoteTarget,
} from "./hosts/types.js";
export { rankHaunted } from "./haunted/rank-haunted.js";
export type { RankHauntedOptions } from "./haunted/rank-haunted.js";
export type { HauntedReport, HauntedFile } from "./ask/types.js";
export { matchRules } from "./history/candidates.js";
export { listCandidates } from "./history/list-candidates.js";
export type {
  ListCandidatesOptions,
  CandidateList,
  CandidatePreview,
  ResolvedListCandidatesOptions,
} from "./history/list-candidates.js";
export {
  makeTestFileMatcher,
  makeNonCodeMatcher,
  makeSecretFileMatcher,
  DEFAULT_TEST_PATTERNS,
  DEFAULT_NON_CODE_PATTERNS,
} from "./classify/files.js";
export { omitSecretHunks } from "./classify/secret-hunks.js";
export { saveReport, readLatestReport } from "./report/store.js";
export type { LatestReport } from "./report/store.js";
export { validateRepo } from "./repo/validate.js";
export { redact } from "./report/redact.js";
export { judge } from "./review/judge.js";
export type { JudgeResult, JudgmentPage } from "./review/judge.js";
export type {
  JudgeInput,
  JudgeDeps,
  TargetInput,
  TargetKind,
  ResolvedTarget,
  JudgmentProgressEvent,
} from "./review/types.js";
export { submitOmens } from "./review/submit.js";
export type { SubmitDeps, SubmitResult, AcceptedOmen } from "./review/submit.js";
export { readLatestVerdict } from "./review/report.js";
export type { LatestVerdict, ReportOmen } from "./review/report.js";
export type { VerdictV1, VerdictCounts } from "./review/verdict-store.js";
export type {
  Omen,
  StoredOmen,
  StoredEvidenceRef,
  OmenEcho,
  Severity,
  RejectCode,
  Rejection,
} from "./review/omen-schema.js";
export { defaultHostBudgetLimit } from "./ask/ask-history.js";
export type { SharedHostBudget } from "./ask/ask-history.js";
export type { HostPullDetails, HostPullFile } from "./hosts/types.js";
export { canonicalRoot } from "./cache/repo-id.js";
