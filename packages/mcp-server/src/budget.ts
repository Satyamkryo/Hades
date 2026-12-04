import {
  makeSecretRedactor,
  omitSecretHunks,
  type AcceptedOmen,
  type HistoryAnswer,
  type HistoryCommit,
  type JudgmentPage,
  type LatestVerdict,
  type ReportOmen,
  type SecretRedactor,
  type SubmitResult,
  type SuggestedTest,
  type TestContext,
  type UnderworldReport,
  type WardPage,
} from "@hades/engine";
import { redactDeep } from "./redact.js";

export const EXCERPT_MAX_CHARS = 2048;
export const RESULT_MAX_BYTES = 60 * 1024;
export const DIFF_COMMITS_MAX = 30;

export interface Capped {
  text: string;
  truncated: boolean;
}



/** Keep the head (diffs show the start of the change). Never splits a surrogate pair. */
export function capHead(text: string, max: number = EXCERPT_MAX_CHARS): Capped {
  const points = Array.from(text);
  if (points.length <= max) return { text, truncated: false };
  return { text: `${points.slice(0, max).join("")}…(truncated)`, truncated: true };
}

/** Keep the tail (test runners print their summary at the end). Never splits a surrogate pair. */
export function capTail(text: string, max: number = EXCERPT_MAX_CHARS): Capped {
  const points = Array.from(text);
  if (points.length <= max) return { text, truncated: false };
  return { text: `…(truncated)${points.slice(points.length - max).join("")}`, truncated: true };
}

/** UTF-8 bytes of the JSON encoding, for the 60 KB output budget. */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export type ShapedHistoryCommit = HistoryCommit & { summaryOnly?: boolean };
export interface ShapedHistory extends Omit<HistoryAnswer, "commits" | "warnings"> {
  commits: ShapedHistoryCommit[];
  warnings: string[];
  truncated?: { commits: number; blameRanges?: number; note: string };
}

/** Last-resort bounds for free-text fields that have no natural limit. */
const WARNINGS_MAX = 20;
const WARNING_MAX_CHARS = 500;
const SHORT_TEXT_MAX_CHARS = 200;
const REASON_MAX_CHARS = 300;
const FILES_MAX = 10;
/** Room kept free in a shaped report for fields the tool adds afterwards (reportPath, warnings). */
const REPORT_RESERVE_BYTES = 2048;

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? "";
}

/** Cut to `max` characters (never splitting a surrogate pair), marked with "…". */
function cutChars(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max).join("")}…`;
}

function capWarnings(warnings: string[]): string[] {
  return warnings.slice(0, WARNINGS_MAX).map((warning) => cutChars(warning, WARNING_MAX_CHARS));
}

function toSummary(commit: ShapedHistoryCommit): ShapedHistoryCommit {
  return {
    ...commit,
    message: firstLine(commit.message),
    diff: "",
    diffTruncated: false,
    summaryOnly: true,
  };
}

/**
 * Shape an `ask_history` answer for the 60 KB tool budget, in order:
 * secret-hunk omission + 2,048-char head cap per diff; commits after the 30th
 * become `summaryOnly`; then, while over the limit: oldest diffs become
 * `summaryOnly`, then oldest commits (and their echo) are dropped, then the
 * newest blame ranges are dropped (largest prefix that fits), then the other
 * warnings are bounded. Every omission is counted in `truncated` and a warning,
 * and the size check includes that metadata.
 */
export function shapeHistory(rawAnswer: HistoryAnswer, redactor: SecretRedactor = makeSecretRedactor(process.env)): ShapedHistory {
  // Redact the full text before a cap could otherwise leave a fragment of a secret
  // that the later exact-value redaction no longer matches.
  const answer = redactDeep(rawAnswer, redactor);
  const commits: ShapedHistoryCommit[] = answer.commits.map((commit) => {
    const filtered = omitSecretHunks(commit.diff);
    const capped = capHead(filtered.text);
    return {
      ...commit,
      diff: capped.text,
      diffTruncated: commit.diffTruncated || capped.truncated,
    };
  });
  for (let i = DIFF_COMMITS_MAX; i < commits.length; i++) {
    commits[i] = toSummary(commits[i]!);
  }

  let echoes = [...answer.echoes];
  const allBlame = answer.blame;
  let blame = allBlame;
  let baseWarnings = [...answer.warnings];
  let cut = 0;
  let blameCut = 0;

  const view = (): ShapedHistory => {
    const warnings = [...baseWarnings];
    let truncated: ShapedHistory["truncated"];
    if (cut > 0 || blameCut > 0) {
      const note = cut > 0 ? `truncated, ${cut} more` : `truncated, ${blameCut} more blame ranges`;
      truncated = { commits: cut, ...(blameCut > 0 ? { blameRanges: blameCut } : {}), note };
      if (cut > 0) warnings.push(`${note} commits (see structured result)`);
      if (blameCut > 0) warnings.push(`truncated, ${blameCut} more blame ranges (see structured result)`);
    }
    return { ...answer, commits, echoes, blame, warnings, ...(truncated !== undefined ? { truncated } : {}) };
  };

  const keepBlame = (keep: number): boolean => {
    blame = allBlame.slice(0, keep);
    blameCut = allBlame.length - keep;
    return jsonBytes(view()) <= RESULT_MAX_BYTES;
  };

  let blameTrimmed = false;
  let warningsCapped = false;
  while (jsonBytes(view()) > RESULT_MAX_BYTES) {
    let index = -1;
    for (let i = commits.length - 1; i >= 0; i--) {
      const commit = commits[i]!;
      if (!commit.summaryOnly && commit.diff !== "") {
        index = i;
        break;
      }
    }
    if (index >= 0) {
      commits[index] = toSummary(commits[index]!);
      cut += 1;
      continue;
    }
    if (commits.length > 0) {
      const dropped = commits.pop()!;
      const echoIndex = echoes.findIndex((echo) => echo.sha === dropped.sha);
      echoes =
        echoIndex >= 0
          ? [...echoes.slice(0, echoIndex), ...echoes.slice(echoIndex + 1)]
          : echoes.slice(0, -1);
      cut += 1;
      continue;
    }
    if (!blameTrimmed && allBlame.length > 0) {
      blameTrimmed = true;
      // Largest prefix of the blame ranges that fits (size only shrinks as ranges are removed).
      if (keepBlame(0)) {
        let lo = 0;
        let hi = allBlame.length - 1;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (keepBlame(mid)) lo = mid;
          else hi = mid - 1;
        }
        keepBlame(lo);
      }
      continue;
    }
    if (!warningsCapped) {
      warningsCapped = true;
      baseWarnings = capWarnings(baseWarnings);
      continue;
    }
    break;
  }
  return view();
}

export interface ShapedReportEntry {
  sha: string;
  message: string;
  matchedRules: string[];
  llmReason: string;
  filesReverted: string[];
  filesRevertedOmitted?: number;
  label: string;
  lostReason?: string;
  testOutputExcerpt: string;
  durationMs: number;
  runs?: number;
  truncated?: boolean;
  excerptOmitted?: boolean;
  /** Escaped entries only. `fixDiff` is capped at 2 KB; `fixDiffTruncated` says when. */
  testContext?: TestContext;
  /** Escaped entries only. `code` is replaced by "" and `codeOmitted` set when over budget. */
  suggestedTest?: SuggestedTest & { codeOmitted?: boolean };
}

export type ShapedUnguarded = UnderworldReport["unguarded"][number] & { filesOmitted?: number };

export interface ShapedReport {
  status: UnderworldReport["status"];
  confirmation: UnderworldReport["confirmation"];
  baseSha: UnderworldReport["baseSha"];
  entries: ShapedReportEntry[];
  unguarded: ShapedUnguarded[];
  totals: UnderworldReport["totals"];
  warnings: string[];
  baseline?: { reason?: string; excerpt: string; truncated?: boolean };
  note?: string;
}

/** Test context for the tool result: the fix diff is head-capped at 2 KB, the message is short. */
function shapeTestContext(context: TestContext): TestContext {
  const capped = capHead(context.fixDiff);
  return {
    ...context,
    message: cutChars(firstLine(context.message), SHORT_TEXT_MAX_CHARS),
    fixDiff: capped.text,
    fixDiffTruncated: context.fixDiffTruncated || capped.truncated,
  };
}
function shortenEntry(entry: ShapedReportEntry): ShapedReportEntry {
  const extraFiles = entry.filesReverted.length - FILES_MAX;
  return {
    ...entry,
    message: cutChars(firstLine(entry.message), SHORT_TEXT_MAX_CHARS),
    llmReason: cutChars(entry.llmReason, REASON_MAX_CHARS),
    ...(entry.lostReason !== undefined ? { lostReason: cutChars(entry.lostReason, REASON_MAX_CHARS) } : {}),
    filesReverted: entry.filesReverted.slice(0, FILES_MAX),
    ...(extraFiles > 0 ? { filesRevertedOmitted: extraFiles } : {}),
    ...(entry.testContext !== undefined
      ? {
          testContext: {
            ...entry.testContext,
            filesReverted: entry.testContext.filesReverted.slice(0, FILES_MAX),
            relatedTests: entry.testContext.relatedTests.slice(0, FILES_MAX),
          },
        }
      : {}),
    ...(entry.suggestedTest !== undefined
      ? {
          suggestedTest: {
            ...entry.suggestedTest,
            explanation: cutChars(entry.suggestedTest.explanation, REASON_MAX_CHARS),
          },
        }
      : {}),
  };
}

function shortenUnguarded(item: ShapedUnguarded): ShapedUnguarded {
  const extraFiles = item.files.length - FILES_MAX;
  return {
    ...item,
    message: cutChars(firstLine(item.message), SHORT_TEXT_MAX_CHARS),
    llmReason: cutChars(item.llmReason, REASON_MAX_CHARS),
    files: item.files.slice(0, FILES_MAX),
    ...(extraFiles > 0 ? { filesOmitted: extraFiles } : {}),
  };
}

/**
 * Shape a Summoning report for the 60 KB tool budget (minus a small reserve for
 * fields the tool adds). Order: tail-cap every `testOutputExcerpt` (and the
 * baseline excerpt) to 2,048 chars; then, while over, drop excerpts from the
 * last entry backwards; then shorten long fields (messages, reasons, file
 * lists, warnings); then drop entries, and unguarded fixes, from the end.
 * `totals` always keeps the real counts, and the note says what was left out.
 * The saved report on disk keeps everything; only the returned copy is shaped.
 */
export function shapeReport(
  rawReport: UnderworldReport,
  reportPath: string | null,
  redactor: SecretRedactor = makeSecretRedactor(process.env),
): ShapedReport {
  // Redact the full text before any tail cap (see shapeHistory).
  const report = redactDeep(rawReport, redactor);
  const entries: ShapedReportEntry[] = report.entries.map((entry) => {
    const capped = capTail(entry.testOutputExcerpt ?? "");
    return {
      sha: entry.sha,
      message: entry.message,
      matchedRules: [...entry.matchedRules],
      llmReason: entry.llmReason,
      filesReverted: [...entry.filesReverted],
      label: entry.label,
      ...(entry.lostReason !== undefined ? { lostReason: entry.lostReason } : {}),
      testOutputExcerpt: capped.text,
      durationMs: entry.durationMs,
      ...(entry.runs !== undefined ? { runs: entry.runs } : {}),
      ...(capped.truncated ? { truncated: true as const } : {}),
      ...(entry.testContext !== undefined ? { testContext: shapeTestContext(entry.testContext) } : {}),
      ...(entry.suggestedTest !== undefined ? { suggestedTest: { ...entry.suggestedTest } } : {}),
    };
  });
  const shaped: ShapedReport = {
    status: report.status,
    confirmation: report.confirmation,
    baseSha: report.baseSha,
    entries,
    unguarded: report.unguarded.map((item) => ({ ...item })),
    totals: report.totals,
    warnings: [...report.warnings],
  };
  if (report.baseline?.excerpt !== undefined) {
    const capped = capTail(report.baseline.excerpt);
    shaped.baseline = {
      ...(report.baseline.reason !== undefined ? { reason: report.baseline.reason } : {}),
      excerpt: capped.text,
      ...(capped.truncated ? { truncated: true as const } : {}),
    };
  }

  const limit = RESULT_MAX_BYTES - REPORT_RESERVE_BYTES;
  const over = (): boolean => jsonBytes(shaped) > limit;

  // First step when over budget: the report file holds the full test code, so drop it here.
  let codeOmitted = 0;
  while (over()) {
    let removed = false;
    for (let i = shaped.entries.length - 1; i >= 0; i--) {
      const test = shaped.entries[i]!.suggestedTest;
      if (test !== undefined && test.codeOmitted !== true) {
        shaped.entries[i] = { ...shaped.entries[i]!, suggestedTest: { ...test, code: "", codeOmitted: true } };
        codeOmitted += 1;
        removed = true;
        break;
      }
    }
    if (!removed) break;
  }
  let omitted = 0;
  while (over()) {
    let removed = false;
    for (let i = shaped.entries.length - 1; i >= 0; i--) {
      const entry = shaped.entries[i]!;
      if (!entry.excerptOmitted && entry.testOutputExcerpt !== "") {
        shaped.entries[i] = { ...entry, testOutputExcerpt: "", excerptOmitted: true };
        omitted += 1;
        removed = true;
        break;
      }
    }
    if (!removed) break;
  }

  let shortened = false;
  if (over()) {
    shortened = true;
    shaped.entries = shaped.entries.map(shortenEntry);
    shaped.unguarded = shaped.unguarded.map(shortenUnguarded);
    shaped.warnings = capWarnings(shaped.warnings);
  }
  let entriesOmitted = 0;
  while (over() && shaped.entries.length > 0) {
    shaped.entries.pop();
    entriesOmitted += 1;
  }
  let unguardedOmitted = 0;
  while (over() && shaped.unguarded.length > 0) {
    shaped.unguarded.pop();
    unguardedOmitted += 1;
  }

  const parts: string[] = [];
  if (codeOmitted > 0) parts.push(`${codeOmitted} suggested test codes omitted`);
  if (omitted > 0) parts.push(`${omitted} more excerpts`);
  if (shortened) parts.push("long fields shortened");
  if (entriesOmitted > 0) parts.push(`${entriesOmitted} entries omitted`);
  if (unguardedOmitted > 0) parts.push(`${unguardedOmitted} unguarded fixes omitted`);
  if (parts.length > 0) {
    const at = reportPath ?? "unknown path";
    shaped.note = `truncated, ${parts.join(", ")}; the full report is at ${at}`;
    shaped.warnings = [...shaped.warnings, shaped.note];
  }
  return shaped;
}

// ---------------------------------------------------------------------------------------------
// Judgment tools
// ---------------------------------------------------------------------------------------------

/**
 * Safety net for a `judge` page. The engine already measured the page against the same limit, so
 * this is not reached in normal use. If a page is still over 60 KB after redaction, history is
 * dropped from its files, last file first, and a warning says so.
 */
export function shapeJudgmentPage(rawPage: JudgmentPage, redactor: SecretRedactor = makeSecretRedactor(process.env)): JudgmentPage {
  const page = redactDeep(rawPage, redactor);
  if (jsonBytes(page) <= RESULT_MAX_BYTES) return page;
  let dropped = 0;
  for (let i = page.files.length - 1; i >= 0 && jsonBytes(page) > RESULT_MAX_BYTES; i--) {
    const header = page.files[i]!.header;
    if (header?.history !== undefined) {
      delete header.history;
      header.historyOmitted = "left out to fit the result size limit";
      dropped += 1;
    }
  }
  if (dropped > 0) page.warnings = [...page.warnings, `history left out of ${dropped} files to fit the result size limit`];
  return page;
}

export type ShapedAcceptedOmen = Omit<AcceptedOmen, "agentPrompt"> & {
  agentPrompt?: string;
  agentPromptOmitted?: true;
};
export type ShapedSubmit = Omit<SubmitResult, "accepted"> & { accepted: ShapedAcceptedOmen[]; note?: string };

/**
 * Shape a `submit_omens` result for the 60 KB budget: rejections first and always complete, then
 * the accepted ids, then each `agentPrompt` while the result stays under the limit. The rest get
 * `agentPromptOmitted: true` and a note that `judgment_report` shows them.
 */
export function shapeSubmitResult(rawResult: SubmitResult, redactor: SecretRedactor = makeSecretRedactor(process.env)): ShapedSubmit {
  const result = redactDeep(rawResult, redactor);
  const accepted: ShapedAcceptedOmen[] = result.accepted.map(({ agentPrompt: _prompt, ...rest }) => ({
    ...rest,
    agentPromptOmitted: true as const,
  }));
  const view = (): ShapedSubmit => ({ ...result, accepted });
  const limit = RESULT_MAX_BYTES - REPORT_RESERVE_BYTES;
  let omitted = accepted.length;
  for (const [i, original] of result.accepted.entries()) {
    const { agentPromptOmitted: _flag, ...rest } = accepted[i]!;
    accepted[i] = { ...rest, agentPrompt: original.agentPrompt };
    if (jsonBytes(view()) > limit) {
      accepted[i] = { ...rest, agentPromptOmitted: true };
      break;
    }
    omitted -= 1;
  }
  const shaped = view();
  if (omitted > 0) shaped.note = `agentPrompt left out for ${omitted} Omens to fit the result size limit; judgment_report shows them`;
  return shaped;
}

const SEVERITY_RANK = { critical: 0, warning: 1, nitpick: 2 } as const;
export type ShapedVerdictOmen = Omit<ReportOmen, "agentPrompt" | "suggestedFix"> & {
  agentPrompt?: string;
  agentPromptOmitted?: true;
  suggestedFix?: string;
  suggestedFixOmitted?: true;
};
export interface ShapedVerdict {
  found: true;
  path: string;
  ageMs: number;
  headMatches: boolean;
  verdict: {
    judgmentId: string;
    repo: string;
    target: unknown;
    baseSide: string;
    newSide: string;
    headAtJudge: string | null;
    createdAt: string;
    updatedAt: string;
    summary?: string;
    counts: { critical: number; warning: number; nitpick: number };
  };
  omens: ShapedVerdictOmen[];
  warnings: string[];
  note?: string;
}

/**
 * Shape the latest verdict for the 60 KB budget (Requirement 14.4), in order: remove
 * `agentPrompt` and `suggestedFix` texts from the last Omen backwards; shorten explanations and
 * the summary; drop Omens from the end, lowest severity first. `verdict.counts` keeps the real
 * numbers and the note says what was left out. The file on disk keeps everything.
 */
export function shapeVerdict(
  rawFound: Extract<LatestVerdict, { found: true }>,
  redactor: SecretRedactor = makeSecretRedactor(process.env),
): ShapedVerdict {
  const found = redactDeep(rawFound, redactor);
  const v = found.verdict;
  const omens: ShapedVerdictOmen[] = found.omens.map((o) => ({ ...o }));
  const shaped: ShapedVerdict = {
    found: true,
    path: found.path,
    ageMs: found.ageMs,
    headMatches: found.headMatches,
    verdict: {
      judgmentId: v.judgmentId,
      repo: v.repo,
      target: v.target,
      baseSide: v.baseSide,
      newSide: v.newSide,
      headAtJudge: v.headAtJudge,
      createdAt: v.createdAt,
      updatedAt: v.updatedAt,
      ...(v.summary !== undefined ? { summary: v.summary } : {}),
      counts: v.counts,
    },
    omens,
    warnings: [...found.warnings],
  };
  const limit = RESULT_MAX_BYTES - REPORT_RESERVE_BYTES;
  const over = (): boolean => jsonBytes(shaped) > limit;
  let textsOmitted = 0;
  for (let i = omens.length - 1; i >= 0 && over(); i--) {
    const { agentPrompt: _p, suggestedFix, ...rest } = omens[i]!;
    omens[i] = {
      ...rest,
      agentPromptOmitted: true,
      ...(suggestedFix !== undefined ? { suggestedFixOmitted: true as const } : {}),
    };
    textsOmitted += 1;
  }
  let shortened = false;
  if (over()) {
    shortened = true;
    for (let i = 0; i < omens.length; i++) omens[i] = { ...omens[i]!, explanation: cutChars(omens[i]!.explanation, 300) };
    if (shaped.verdict.summary !== undefined) shaped.verdict.summary = cutChars(shaped.verdict.summary, 500);
  }
  let dropped = 0;
  while (over() && omens.length > 0) {
    // The last Omen of the lowest severity goes first.
    let victim = omens.length - 1;
    for (let i = omens.length - 1; i >= 0; i--) {
      if (SEVERITY_RANK[omens[i]!.severity] > SEVERITY_RANK[omens[victim]!.severity]) victim = i;
    }
    omens.splice(victim, 1);
    dropped += 1;
  }
  const parts: string[] = [];
  if (textsOmitted > 0) parts.push(`${textsOmitted} agent prompts and fixes left out`);
  if (shortened) parts.push("long text shortened");
  if (dropped > 0) parts.push(`${dropped} more Omens not shown`);
  if (parts.length > 0) {
    shaped.note = `truncated, ${parts.join(", ")}; the verdict file at ${found.path} keeps everything`;
    shaped.warnings = [...shaped.warnings, shaped.note];
  }
  return shaped;
}

// ---------------------------------------------------------------------------------------------
// Warding tools
// ---------------------------------------------------------------------------------------------

/**
 * Shape a `ward` page for the 60 KB tool budget. The engine already packs
 * pages under the same limit, so this is a safety net: if a page is still
 * over budget after redaction, Finding snippets are dropped from the last
 * Finding backwards, with a note. Stored briefs and reports keep everything.
 */
export function shapeWardPage(rawPage: WardPage, redactor: SecretRedactor = makeSecretRedactor(process.env)): WardPage {
  const page = redactDeep(rawPage, redactor);
  if (jsonBytes(page) <= RESULT_MAX_BYTES) return page;
  let dropped = 0;
  for (let i = page.findings.length - 1; i >= 0 && jsonBytes(page) > RESULT_MAX_BYTES; i--) {
    const finding = page.findings[i]!;
    if (finding.snippet !== undefined) {
      delete finding.snippet;
      dropped += 1;
    }
  }
  if (dropped > 0) {
    page.warnings = [...page.warnings, `${dropped} Finding snippets left out to fit the result size limit`];
  }
  return page;
}