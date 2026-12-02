import { askHistory, type HistoryDeps, type SharedHostBudget } from "../ask/ask-history.js";
import type { Echo, HistoryAnswer } from "../ask/types.js";
import { makeSecretFileMatcher } from "../classify/files.js";
import { HadesAbortError } from "../errors.js";
import type { SourceKind } from "../echo/sources.js";
import { cutText } from "../summon/test-context.js";
import type { DiffFile } from "./diff-parse.js";
import type { JudgmentProgressEvent } from "./types.js";

/** History context is built for at most this many files per Judgment (Requirement 7.9). */
export const MAX_HISTORY_FILES = 20;
/** The history reader gets at most this many commits per file, so one file cannot drain the budget. */
const COMMITS_PER_FILE = 10;
/** Diff excerpts from history keep the existing cap (Requirement 7.4). */
export const EXCERPT_CHARS = 2048;
const MAX_EXCERPTS = 3;

/** A record a `said` echo may quote. Ids: `commit:<sha>`, `pr:<n>`, `issue:<n>`, `review:<id>`. */
export interface BriefSource {
  id: string;
  kind: SourceKind;
  ref: string;
  url?: string;
  /** Untrusted text. */
  text: string;
}

export interface BriefEcho {
  sha: string;
  confidence: Echo["confidence"];
  text: string;
  sourceId?: string;
  prNumber?: number;
  issueNumbers: number[];
}

/** The history context of one changed file, read as of the Base side. */
export interface FileHistory {
  at: string;
  echoes: BriefEcho[];
  commits: { sha: string; subject: string; date: string }[];
  excerpts: { sha: string; diff: string; truncated: boolean }[];
  warnings: string[];
}

export interface HistoryResult {
  /** By the file's New-side path. */
  byPath: Map<string, FileHistory>;
  /** Eligible files that got no history context (past the limit, or no Base side commit). */
  omitted: Set<string>;
  /** Unique by id across the brief. */
  sources: Map<string, BriefSource>;
  warnings: string[];
}

export interface HistoryOptions {
  /** The Base side commit; absent when the Base side is the empty tree or not in the Repo. */
  at: string | undefined;
  hostBudget: SharedHostBudget;
  deps?: Pick<HistoryDeps, "host" | "llm" | "llmModel" | "env" | "hadesHome" | "now">;
  signal?: AbortSignal;
  onProgress?: (event: JudgmentProgressEvent) => void;
  /** Tests only. Default `MAX_HISTORY_FILES`. */
  maxFiles?: number;
}

const SOURCE_PREFIX: Record<SourceKind, string> = {
  "commit-message": "commit",
  "pr-body": "pr",
  "issue-body": "issue",
  "review-comment": "review",
};

/**
 * The Base-side span the diff touches: the deleted lines, and for a hunk that only adds lines
 * its Base-side range (`[s, s]` for an insertion at `s`, `[1, 1]` for one at line 0). Undefined
 * when no hunk says (binary, mode change, rename without edits): history of the whole file.
 */
export function baseSpan(file: DiffFile): [number, number] | undefined {
  let min = Infinity;
  let max = -Infinity;
  const take = (a: number, b: number): void => {
    min = Math.min(min, a);
    max = Math.max(max, b);
  };
  for (const hunk of file.hunks) {
    const deleted = hunk.lines.filter((l) => l.kind === "deleted" && l.base !== undefined);
    if (deleted.length > 0) {
      for (const l of deleted) take(l.base!, l.base!);
    } else if (hunk.baseLines === 0) {
      const s = Math.max(1, hunk.baseStart);
      take(s, s);
    } else {
      take(Math.max(1, hunk.baseStart), Math.max(1, hunk.baseStart + hunk.baseLines - 1));
    }
  }
  return Number.isFinite(min) ? [min, max] : undefined;
}

function eligible(file: DiffFile, isSecret: (p: string) => boolean): boolean {
  return (
    file.status !== "added" &&
    file.secretOmitted !== true &&
    file.diffOmitted !== true &&
    file.lockfile !== true &&
    !isSecret(file.path)
  );
}

function subjectOf(message: string): string {
  return message.split(/\r?\n/, 1)[0] ?? "";
}

/** Add the Sources one answer offers; an id seen before keeps its first text. */
function collectSources(answer: HistoryAnswer, sources: Map<string, BriefSource>): void {
  const add = (source: BriefSource): void => {
    if (!sources.has(source.id)) sources.set(source.id, source);
  };
  for (const commit of answer.commits) {
    add({ id: `commit:${commit.sha}`, kind: "commit-message", ref: commit.sha, text: commit.message });
  }
  for (const echo of answer.echoes) {
    if (echo.confidence !== "said" || echo.source === undefined || echo.source.kind === "commit-message") continue;
    const id = `${SOURCE_PREFIX[echo.source.kind]}:${echo.source.ref}`;
    add({
      id,
      kind: echo.source.kind,
      ref: echo.source.ref,
      ...(echo.source.url !== undefined ? { url: echo.source.url } : {}),
      text: echo.text,
    });
  }
}

function toFileHistory(answer: HistoryAnswer, at: string): FileHistory {
  const echoes: BriefEcho[] = answer.echoes.map((echo) => ({
    sha: echo.sha,
    confidence: echo.confidence,
    text: echo.text,
    ...(echo.confidence === "said" && echo.source !== undefined
      ? { sourceId: `${SOURCE_PREFIX[echo.source.kind]}:${echo.source.ref}` }
      : {}),
    ...(echo.prNumber !== undefined ? { prNumber: echo.prNumber } : {}),
    issueNumbers: echo.issueNumbers,
  }));
  const explained = new Set(answer.echoes.filter((e) => e.confidence !== "none").map((e) => e.sha));
  const excerpts = answer.commits
    .filter((c) => explained.has(c.sha) && c.diff !== "")
    .slice(0, MAX_EXCERPTS)
    .map((c) => {
      const cut = cutText(c.diff, EXCERPT_CHARS);
      return { sha: c.sha, diff: cut.text, truncated: c.diffTruncated || cut.truncated };
    });
  return {
    at,
    echoes,
    commits: answer.commits.slice(0, 10).map((c) => ({ sha: c.sha, subject: subjectOf(c.message), date: c.date })),
    excerpts,
    warnings: answer.warnings,
  };
}

function hostLabel(answer: HistoryAnswer): string {
  if (answer.host.mode === "local") return "GitHub";
  return answer.host.host === "github.com" ? "GitHub" : `GitHub Enterprise (${answer.host.host})`;
}

/**
 * History context for the changed files, in brief order (Requirement 7).
 *
 * For each eligible file (not added, not a Secret file, not a Lockfile, not `diffOmitted`), up
 * to 20 files, one after the other: one `askHistory` for the Base-side name and span, as of the
 * Base side commit, spending from the one shared host budget. A history failure is a warning on
 * that file; an abort stops the Judgment. Without a Base side commit (`at` absent) every
 * eligible file is omitted, with no warning here.
 *
 * Files whose answer has host reads disabled only because the shared budget was already spent or
 * rate limited are not shown as "host reads off": they are counted, and ONE warning says so
 * ("<host> request budget spent: N files have no <host> context (commit messages only)", or
 * "... rate limited until <time>: ..."). A Repo with no host, or `host: null`, is not counted.
 */
export async function readHistory(
  repo: string,
  files: readonly DiffFile[],
  opts: HistoryOptions,
): Promise<HistoryResult> {
  const { signal, hostBudget, at } = opts;
  const maxFiles = opts.maxFiles ?? MAX_HISTORY_FILES;
  const isSecret = makeSecretFileMatcher();
  const byPath = new Map<string, FileHistory>();
  const omitted = new Set<string>();
  const sources = new Map<string, BriefSource>();
  const warnings: string[] = [];

  const candidates = files.filter((f) => eligible(f, isSecret));
  if (at === undefined) {
    for (const f of candidates) omitted.add(f.path);
    return { byPath, omitted, sources, warnings };
  }

  const run = candidates.slice(0, maxFiles);
  for (const f of candidates.slice(maxFiles)) omitted.add(f.path);
  if (candidates.length > maxFiles) {
    const n = candidates.length - maxFiles;
    warnings.push(
      `history context was built for the first ${maxFiles} files; ${n} more ${n === 1 ? "file has" : "files have"} none`,
    );
  }

  let starved = 0;
  let starvedBy: "budget" | "rate-limit" = "budget";
  let label = "GitHub";
  for (const [index, file] of run.entries()) {
    if (signal?.aborted) throw new HadesAbortError();
    opts.onProgress?.({ phase: "history", index: index + 1, total: run.length, file: file.path });
    const exhaustedBefore = hostBudget.rateLimited || hostBudget.used >= hostBudget.limit;
    const span = baseSpan(file);
    try {
      const answer = await askHistory(
        repo,
        file.previousPath ?? file.path,
        { at, maxCommits: COMMITS_PER_FILE, excerptChars: EXCERPT_CHARS, ...(span ? { lines: span } : {}) },
        { ...opts.deps, hostBudget },
      );
      const noHostReads = answer.host.mode !== "local" && answer.host.disabled === true;
      if (noHostReads && exhaustedBefore && opts.deps?.host !== null) {
        starved += 1;
        starvedBy = hostBudget.rateLimited ? "rate-limit" : "budget";
        label = hostLabel(answer);
      }
      collectSources(answer, sources);
      byPath.set(file.path, toFileHistory(answer, at));
    } catch (error) {
      if (error instanceof HadesAbortError || signal?.aborted) throw new HadesAbortError();
      const message = error instanceof Error ? error.message : String(error);
      byPath.set(file.path, {
        at, echoes: [], commits: [], excerpts: [], warnings: [`history could not be read: ${message}`],
      });
    }
  }

  if (starved > 0) {
    const files = `${starved} ${starved === 1 ? "file has" : "files have"} no ${label} context (commit messages only)`;
    warnings.push(
      starvedBy === "rate-limit"
        ? `${label} request rate limited${hostBudget.resetAt !== undefined ? ` until ${hostBudget.resetAt}` : ""}: ${files}`
        : `${label} request budget spent: ${files}`,
    );
  }
  return { byPath, omitted, sources, warnings };
}
