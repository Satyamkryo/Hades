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
export { redactUnderworldReport } from "./report/redact-report.js";
export { MASK, SECRET_ENV_NAMES, makeSecretRedactor } from "./secrets/redact.js";
export type { SecretRedactor } from "./secrets/redact.js";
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
export type { VerdictV1, VerdictCounts, VerdictPullRequest, VerdictLookup } from "./review/verdict-store.js";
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
export { readHostSettings } from "./hosts/config.js";
export { readRemoteTarget } from "./hosts/remote.js";
export { defaultHadesHome, repoFolder } from "./home/layout.js";
export { canonicalRoot } from "./cache/repo-id.js";
export { ward, wardNeedsScan } from "./ward/ward.js";
export { readWardReport } from "./ward/report.js";
export type { WardInput, WardDeps, WardPage, WardProgressEvent, ScanCounts, SkipReason } from "./ward/types.js";
export type { StoredBriefV2, StoredWardSection } from "./review/brief-store.js";
export { findBriefById, readBrief } from "./review/brief-store.js";
export type { StoredBriefV1, BriefLookup, StoredBrief } from "./review/brief-store.js";
export { withJudgmentLock, writeAtomic, findVerdictById, findNewestVerdict } from "./review/verdict-store.js";
export type { NewestVerdict } from "./review/verdict-store.js";
export { storeWard, appendWard } from "./ward/brief-ward.js";
export { saveWarding, findNewestWarding, readWarding } from "./ward/report-store.js";
export type { WardReport, NewestWarding } from "./ward/report-store.js";
export { runScanners } from "./ward/run.js";
export { detectScanner, resolveScanner } from "./runners/detect.js";
export type { ScannerDetection, DetectStatus, DetectDeps, ResolvedScanner, ResolveStatus, ResolveOpts } from "./runners/detect.js";
export { MANIFESTS, ALLOWED_DOWNLOAD_HOSTS, DOWNLOAD_WAIT_MS, releaseUrl } from "./external-tools/manifest.js";
export type { ManagedTool, ToolManifest, ToolAsset } from "./external-tools/manifest.js";
export { platformKey } from "./external-tools/platform.js";
export type { PlatformKey } from "./external-tools/platform.js";
export { externalToolsDir, isInsideRepoFolder, resetExternalToolsDirForTests } from "./external-tools/folder.js";
export { autoInstall, externalToolsMirror, resetExternalToolsSettingsForTests } from "./external-tools/settings.js";
export { ensureTool, abortExternalToolDownloads, resetExternalToolsForTests } from "./external-tools/manager.js";
export type { EnsureResult, EnsureOpts } from "./external-tools/manager.js";
export { installTool } from "./external-tools/install.js";
export { checkInstalled, resetInstallCheckForTests } from "./external-tools/verify.js";
export { findingDedupeKey } from "./ward/finding.js";
export {
  PREVIEW_ID,
  isPreviewId,
  assertPreviewId,
  canonicalJson,
  previewIdForCanonical,
  previewIdForContent,
} from "./confirm/preview-id.js";
export {
  PREVIEW_TTL_MS,
  MAX_STORED_PREVIEWS,
  buildPreview,
  savePreview,
  loadPreview,
  checkPreview,
} from "./confirm/preview-store.js";
export type { StoredPreview, PreviewLookup, PreviewCheck } from "./confirm/preview-store.js";
export {
  ARCHIVE_STEERING_MARKER,
  ARCHIVE_HOOK_MARKER,
  buildCommentMarker,
  buildReviewMarker,
  parseMarker,
} from "./confirm/markers.js";
export type { ParsedMarker } from "./confirm/markers.js";
export { QUOTED_LABEL, escapeMarkdownText, fenceForCode, fencedDiff } from "./confirm/markdown.js";
export { readArchiveInputs } from "./archive/inputs.js";
export type {
  ArchiveInputs,
  ArchiveHauntedFile,
  ArchiveEscapedSoul,
  ArchiveOmenTheme,
  ArchiveWardingFinding,
} from "./archive/inputs.js";
export { buildSteeringFile, STEERING_MAX_CHARS } from "./archive/steering.js";
export type { SteeringFile } from "./archive/steering.js";
export {
  ARCHIVE_FILES,
  HOOK_REL_PATH,
  archiveAbsPath,
  archiveRelPath,
  markerFor,
  sha256Hex,
  assertSafeArchivePaths,
  writeArchiveFile,
  readArchiveRecord,
  writeArchiveRecord,
  clearArchiveRecord,
  removeRecordedDirs,
  ensureArchiveParentDirs,
} from "./archive/files.js";
export type { ArchiveFileKind, ArchiveFileDef, ArchiveRecord } from "./archive/files.js";
export {
  ARCHIVE_GIT_NOTE,
  ARCHIVE_SURFACES_NOTE,
  archivePreview,
  archiveWrite,
  archiveRemove,
} from "./archive/archive.js";
export type {
  ArchiveFileAction,
  ArchiveFilePreview,
  StoredArchiveFile,
  StoredArchiveContent,
  ArchivePreviewResult,
} from "./archive/archive.js";
export { parseHunks, parseHunksDetailed } from "./review/diff-parse.js";
export type { DiffFile, Hunk } from "./review/diff-parse.js";
export { agentPrompt, escapedSoul } from "./review/derive.js";
