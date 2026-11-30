import type { UnderworldReport } from "../src/index.js";

export { reportPath } from "../src/report/store.js";

export const CTRL_C_NOTE =
  "Summoning runs the repo's own test scripts in temporary worktrees. " +
  "Press Ctrl+C to stop; leftover worktrees will be listed with cleanup commands.";

const shortSha = (sha: string): string => sha.slice(0, 7);

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? "";
}

/** Human-readable summary of a report, one string per output line. */
export function formatSummary(
  report: UnderworldReport,
  given: { testCommand?: boolean } = {},
): string[] {
  const t = report.totals;
  const lines: string[] = [];
  lines.push(`Repo: ${report.repo}`);
  lines.push(`Base: ${shortSha(report.baseSha)}  Status: ${report.status}`);
  // report.options is already redacted by the engine.
  const command =
    report.status === "no-tests" && !given.testCommand
      ? "none (no test script in package.json)"
      : `${report.options.testCommand}${given.testCommand ? "" : " (default)"}`;
  lines.push(`test command: ${command}`);
  lines.push(`timeout: ${report.options.timeoutMs / 1000}s`);
  lines.push(
    `Totals: scanned ${t.commitsScanned}, candidates ${t.candidates}, ` +
      `rejected ${t.rejectedByLlm}, llm errors ${t.llmErrors}, unchecked ${t.unchecked}, ` +
      `processed ${t.processed}, escaped ${t.escaped}, buried ${t.buried}, lost ${t.lost}`,
  );
  for (const w of report.warnings) lines.push(`Warning: ${w}`);

  if (report.status === "baseline-failed") {
    lines.push(`Baseline failed: ${report.baseline?.reason ?? "unknown reason"}`);
    if (report.baseline?.excerpt) lines.push(report.baseline.excerpt);
    return lines;
  }
  if (report.status === "no-tests") {
    lines.push(`No test suite. ${t.unguarded} past fixes are unguarded.`);
    for (const u of report.unguarded) {
      lines.push(`  unguarded ${shortSha(u.sha)} ${firstLine(u.message)} [${u.files.join(", ")}]`);
    }
    return lines;
  }
  for (const e of report.entries) {
    const lost = e.lostReason !== undefined ? ` (${e.lostReason})` : "";
    lines.push(
      `  ${e.label} ${shortSha(e.sha)} ${firstLine(e.message)} ` +
        `[reverted: ${e.filesReverted.join(", ") || "none"}]${lost}`,
    );
  }
  lines.push(...formatTestContexts(report));
  return lines;
}

/** Test context and Suggested tests of the Escaped souls. Nothing here is added to the repo. */
export function formatTestContexts(report: UnderworldReport): string[] {
  const lines: string[] = [];
  for (const e of report.entries) {
    const context = e.testContext;
    if (context === undefined) continue;
    lines.push(`Test context for ${shortSha(e.sha)} ${firstLine(e.message)}:`);
    lines.push(`  test command: ${context.testCommand}`);
    lines.push(`  related tests: ${context.relatedTests.join(", ") || "none found"}`);
    lines.push(`  fix diff${context.fixDiffTruncated ? " (truncated)" : ""}:`);
    for (const l of context.fixDiff.split(/\r?\n/)) lines.push(`    ${l}`);
    const test = e.suggestedTest;
    if (test !== undefined) {
      lines.push(`Suggested test for ${shortSha(e.sha)}: ${test.path} (not added to the repo, not run)`);
      lines.push(`  ${test.explanation}`);
      for (const l of test.code.split(/\r?\n/)) lines.push(`    ${l}`);
    }
  }
  return lines;
}
export function exitCodeFor(status: UnderworldReport["status"]): number {
  return status === "baseline-failed" ? 2 : 0;
}
