import type { SecretRedactor } from "../secrets/redact.js";
import { maskLeadingEnv } from "./redact.js";
import type { SummonEntry, UnderworldReport } from "./types.js";

/**
 * Apply the Shared helper's string form to every free-text field of an
 * Underworld report: entry excerpts, Test context excerpts and messages,
 * suggested-test texts, baseline excerpts and every warning. Pure: the input
 * is not changed.
 *
 * Missing fields (reports saved before some field existed) are left alone.
 *
 * Known gap: secrets in an unknown format are not caught.
 */
export function redactUnderworldReport(
  report: UnderworldReport,
  redactor: SecretRedactor,
): UnderworldReport {
  const text = (value: string): string => redactor.text(value);
  const str = (value: unknown): value is string => typeof value === "string";
  const texts = (values: readonly string[]): string[] => values.map(text);
  const cleanCommand = (value: string): string => redactor.text(maskLeadingEnv(value));
  const rawOptions = (report as unknown as { options?: unknown }).options;
  const cleanOpts =
    rawOptions !== undefined && typeof rawOptions === "object" && rawOptions !== null
      ? (() => {
          const opts = rawOptions as { testCommand?: unknown; installCommand?: unknown };
          return {
            ...(rawOptions as object),
            ...(opts.testCommand !== undefined && str(opts.testCommand)
              ? { testCommand: cleanCommand(opts.testCommand) }
              : {}),
            ...(opts.installCommand !== undefined && str(opts.installCommand)
              ? { installCommand: cleanCommand(opts.installCommand) }
              : {}),
          } as UnderworldReport["options"];
        })()
      : undefined;
  return {
    ...report,
    ...(cleanOpts !== undefined ? { options: cleanOpts } : {}),
    warnings: Array.isArray(report.warnings) ? report.warnings.map((w) => (str(w) ? text(w) : w)) : report.warnings,
    entries: (report.entries ?? []).map((entry) => ({
      ...entry,
      ...(str((entry as { message?: unknown }).message) ? { message: text(entry.message) } : {}),
      ...(str((entry as { llmReason?: unknown }).llmReason) ? { llmReason: text(entry.llmReason) } : {}),
      ...(str((entry as { testOutputExcerpt?: unknown }).testOutputExcerpt)
        ? { testOutputExcerpt: text(entry.testOutputExcerpt) }
        : {}),
      ...(str((entry as { lostReason?: unknown }).lostReason)
        ? { lostReason: text(entry.lostReason as string) as SummonEntry["lostReason"] }
        : {}),
      ...(str((entry as { cleanupWarning?: unknown }).cleanupWarning)
        ? { cleanupWarning: text(entry.cleanupWarning as string) }
        : {}),
      ...(entry.testContext !== undefined
        ? {
            testContext: {
              ...entry.testContext,
              ...((entry.testContext as { message?: unknown }).message !== undefined &&
              str((entry.testContext as { message?: unknown }).message)
                ? { message: text(entry.testContext.message) }
                : {}),
              ...((entry.testContext as { fixDiff?: unknown }).fixDiff !== undefined &&
              str((entry.testContext as { fixDiff?: unknown }).fixDiff)
                ? { fixDiff: text(entry.testContext.fixDiff) }
                : {}),
              ...((entry.testContext as { testCommand?: unknown }).testCommand !== undefined &&
              str((entry.testContext as { testCommand?: unknown }).testCommand)
                ? {
                    testCommand: cleanCommand(
                      (entry.testContext as { testCommand: string }).testCommand,
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(entry.suggestedTest !== undefined
        ? {
            suggestedTest: {
              ...entry.suggestedTest,
              ...(str((entry.suggestedTest as { path?: unknown }).path)
                ? { path: text(entry.suggestedTest.path) }
                : {}),
              ...(str((entry.suggestedTest as { code?: unknown }).code)
                ? { code: text(entry.suggestedTest.code) }
                : {}),
              ...(str((entry.suggestedTest as { explanation?: unknown }).explanation)
                ? { explanation: text(entry.suggestedTest.explanation) }
                : {}),
              ...(str((entry.suggestedTest as { verificationReason?: unknown }).verificationReason)
                ? {
                    verificationReason: text(
                      (entry.suggestedTest as { verificationReason: string }).verificationReason,
                    ),
                  }
                : {}),
            },
          }
        : {}),
    })),
    unguarded: (report.unguarded ?? []).map((fix) => ({
      ...fix,
      ...(str((fix as { message?: unknown }).message) ? { message: text(fix.message) } : {}),
      ...(str((fix as { llmReason?: unknown }).llmReason) ? { llmReason: text(fix.llmReason) } : {}),
    })),
    rejected: (report.rejected ?? []).map((note) => ({
      ...note,
      ...(str((note as { message?: unknown }).message) ? { message: text(note.message) } : {}),
      ...(str((note as { reason?: unknown }).reason) ? { reason: text(note.reason) } : {}),
    })),
    llmErrors: (report.llmErrors ?? []).map((note) => ({
      ...note,
      ...(str((note as { message?: unknown }).message) ? { message: text(note.message) } : {}),
      ...(str((note as { reason?: unknown }).reason) ? { reason: text(note.reason) } : {}),
    })),
    ...(report.baseline !== undefined
      ? {
          baseline: {
            ...report.baseline,
            ...((report.baseline as { reason?: unknown }).reason !== undefined &&
            str((report.baseline as { reason?: unknown }).reason)
              ? { reason: text((report.baseline as { reason: string }).reason) }
              : {}),
            ...((report.baseline as { excerpt?: unknown }).excerpt !== undefined &&
            str((report.baseline as { excerpt?: unknown }).excerpt)
              ? { excerpt: text((report.baseline as { excerpt: string }).excerpt) }
              : {}),
            ...((report.baseline as { worktreePath?: unknown }).worktreePath !== undefined &&
            str((report.baseline as { worktreePath?: unknown }).worktreePath)
              ? { worktreePath: text((report.baseline as { worktreePath: string }).worktreePath) }
              : {}),
            ...((report.baseline as { cleanupWarning?: unknown }).cleanupWarning !== undefined &&
            str((report.baseline as { cleanupWarning?: unknown }).cleanupWarning)
              ? {
                  cleanupWarning: text(
                    (report.baseline as { cleanupWarning: string }).cleanupWarning,
                  ),
                }
              : {}),
            ...((report.baseline as { cleanupError?: unknown }).cleanupError !== undefined &&
            str((report.baseline as { cleanupError?: unknown }).cleanupError)
              ? {
                  cleanupError: text((report.baseline as { cleanupError: string }).cleanupError),
                }
              : {}),
          },
        }
      : {}),
  };
}
