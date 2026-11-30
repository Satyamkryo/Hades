import { describe, expect, it } from "vitest";
import type { HistoryAnswer, UnderworldReport } from "@hades/engine";
import {
  capHead,
  capTail,
  DIFF_COMMITS_MAX,
  EXCERPT_MAX_CHARS,
  jsonBytes,
  RESULT_MAX_BYTES,
  shapeHistory,
  shapeReport,
} from "../src/budget.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

function historyCommit(sha: string, diff: string) {
  return {
    sha,
    message: `fix ${sha.slice(0, 7)}\nbody`,
    author: "Ada",
    date: "2026-01-01T00:00:00.000Z",
    diff,
    diffTruncated: false,
    foundBy: ["file-log" as const],
  };
}

function historyAnswer(count: number, diffChars: number): HistoryAnswer {
  const commits = Array.from({ length: count }, (_, i) => {
    const sha = `${(i + 1).toString(16).padStart(7, "0")}${"0".repeat(33)}`.slice(0, 40);
    return historyCommit(sha, "x".repeat(diffChars));
  });
  return {
    repo: "/repo",
    file: "src/a.ts",
    headSha: "h".repeat(40),
    host: { mode: "local" },
    blame: [],
    commits: commits as HistoryAnswer["commits"],
    echoes: commits.map((c) => ({
      sha: c.sha,
      issueNumbers: [],
      confidence: "none" as const,
      text: "No commit message, pull request or issue explains this change.",
    })),
    warnings: [],
  };
}

function underworldReport(entries: number, excerptChars: number): UnderworldReport {
  return {
    status: "ok",
    repo: "/repo",
    baseSha: "b".repeat(40),
    confirmation: "rules",
    options: { testCommand: "npm test", timeoutMs: 120_000 },
    deps: { method: "none", workspace: false },
    warnings: [],
    entries: Array.from({ length: entries }, (_, i) => ({
      sha: `${(i + 1).toString(16).padStart(7, "0")}${"1".repeat(33)}`.slice(0, 40),
      message: `fix ${i}`,
      matchedRules: ["keyword"] as const,
      llmReason: "not checked: no LLM configured",
      filesReverted: ["src/a.ts"],
      label: "escaped" as const,
      testOutputExcerpt: "o".repeat(excerptChars),
      durationMs: 1,
      runs: 1,
    })),
    unguarded: [],
    rejected: [],
    llmErrors: [],
    totals: {
      commitsScanned: entries,
      candidates: entries,
      rejectedByLlm: 0,
      llmErrors: 0,
      unchecked: 0,
      staleCleaned: 0,
      processed: entries,
      escaped: entries,
      buried: 0,
      lost: 0,
      unguarded: 0,
    },
    droppedUnverified: [],
  } as unknown as UnderworldReport;
}

describe("budget caps", () => {
  it("never splits a surrogate pair", () => {
    const pair = "😀".repeat(10);
    const head = capHead(pair, 5);
    expect(head.truncated).toBe(true);
    expect(Array.from(head.text.replace("…(truncated)", "")).length).toBe(5);
    const tail = capTail(pair, 5);
    expect(tail.truncated).toBe(true);
    expect(Array.from(tail.text.replace("…(truncated)", "")).length).toBe(5);
  });

  it("keeps the head for diffs and the tail for test output", () => {
    const head = capHead(`START-${"x".repeat(3000)}-END`);
    expect(head.truncated).toBe(true);
    expect(head.text.startsWith("START-")).toBe(true);
    expect(head.text).toContain("…(truncated)");

    const tail = capTail(`START-${"y".repeat(3000)}-END`);
    expect(tail.truncated).toBe(true);
    expect(tail.text.endsWith("-END")).toBe(true);
    expect(tail.text).toContain("…(truncated)");
  });

  it("leaves short text alone", () => {
    expect(capHead("abc")).toEqual({ text: "abc", truncated: false });
    expect(capTail("abc")).toEqual({ text: "abc", truncated: false });
    expect(EXCERPT_MAX_CHARS).toBe(2048);
    expect(RESULT_MAX_BYTES).toBe(60 * 1024);
    expect(jsonBytes({ a: 1 })).toBe(Buffer.byteLength(JSON.stringify({ a: 1 }), "utf8"));
  });
});

describe("shapeHistory", () => {
  it("omits secret hunks then caps each diff to 2048", () => {
    const answer = historyAnswer(1, 10);
    answer.commits[0] = {
      ...answer.commits[0]!,
      diff: 'diff --git a/.env b/.env\n+SECRET=top-secret-marker\n\ndiff --git a/src/a.ts b/src/a.ts\n+ok',
    };
    const shaped = shapeHistory(answer);
    expect(shaped.commits[0]!.diff).toContain("secret file omitted: .env");
    expect(shaped.commits[0]!.diff).not.toContain("top-secret-marker");
    expect(shaped.commits[0]!.diff.length).toBeLessThanOrEqual(EXCERPT_MAX_CHARS + 50);

    const long = historyAnswer(1, 5000);
    const shapedLong = shapeHistory(long);
    expect(shapedLong.commits[0]!.diffTruncated).toBe(true);
    expect(shapedLong.commits[0]!.diff).toContain("…(truncated)");
  });

  it("turns commits after the 30th into summaryOnly with echoes kept", () => {
    const answer = historyAnswer(40, 100);
    const shaped = shapeHistory(answer);
    expect(shaped.commits.length).toBe(40);
    expect(shaped.commits.slice(0, DIFF_COMMITS_MAX).every((c) => !c.summaryOnly)).toBe(true);
    const tail = shaped.commits.slice(DIFF_COMMITS_MAX);
    expect(tail.length).toBe(10);
    expect(tail.every((c) => c.summaryOnly === true && c.diff === "")).toBe(true);
    expect(tail.every((c) => !c.message.includes("\n"))).toBe(true);
    expect(shaped.echoes.length).toBe(40);
  });

  it("converts oldest diffs then drops oldest commits until under 60 KB, with N in note", () => {
    const answer = historyAnswer(40, 5000);
    const shaped = shapeHistory(answer);
    expect(jsonBytes(shaped)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    if (shaped.truncated !== undefined) {
      expect(shaped.truncated.note).toBe(`truncated, ${shaped.truncated.commits} more`);
      expect(shaped.warnings.some((w) => w.includes(`truncated, ${shaped.truncated!.commits} more`))).toBe(true);
      expect(shaped.truncated.commits).toBeGreaterThan(0);
    }
    // Every remaining excerpt fits the per-diff budget (plus marker).
    for (const commit of shaped.commits) {
      expect(commit.diff.length).toBeLessThanOrEqual(EXCERPT_MAX_CHARS + 50);
    }
  });

  it("trims blame ranges and records them when commits alone cannot fit it", () => {
    const answer = historyAnswer(2, 100);
    answer.blame = Array.from({ length: 5000 }, (_, i) => ({ start: i + 1, end: i + 1, sha: "a".repeat(40) }));
    expect(jsonBytes(answer)).toBeGreaterThan(RESULT_MAX_BYTES);
    const shaped = shapeHistory(answer);
    expect(jsonBytes(shaped)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    expect(shaped.blame.length).toBeGreaterThan(0);
    expect(shaped.blame.length).toBeLessThan(5000);
    // Commits are dropped first; blame is trimmed only once none are left.
    expect(shaped.commits.length).toBe(0);
    expect(shaped.truncated?.blameRanges).toBe(5000 - shaped.blame.length);
    expect(shaped.warnings.some((w) => w.includes(`${5000 - shaped.blame.length} more blame ranges`))).toBe(true);
    // The kept ranges are the first ones, in order.
    expect(shaped.blame[0]!.start).toBe(1);
  });

  it("bounds huge warnings as the last resort and still fits", () => {
    const answer = historyAnswer(1, 10);
    answer.warnings = Array.from({ length: 200 }, () => "w".repeat(2000));
    const shaped = shapeHistory(answer);
    expect(jsonBytes(shaped)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
  });
});

describe("shapeReport", () => {
  it("keeps the tail of test output and marks truncation", () => {
    const report = underworldReport(1, 5000);
    const shaped = shapeReport(report, "/tmp/r.json");
    expect(shaped.entries[0]!.testOutputExcerpt.endsWith("ooo")).toBe(true);
    expect(shaped.entries[0]!.truncated).toBe(true);
    // The input report keeps its full excerpts.
    expect(report.entries[0]!.testOutputExcerpt.length).toBe(5000);
  });

  it("omits excerpts from the end until under 60 KB, with N in the note", () => {
    const report = underworldReport(30, 10_000);
    const before = report.entries[0]!.testOutputExcerpt;
    const shaped = shapeReport(report, "/tmp/underworld.json");
    expect(jsonBytes(shaped)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    const omitted = shaped.entries.filter((e) => e.excerptOmitted).length;
    expect(omitted).toBeGreaterThan(0);
    // Omission proceeds from the last entry backwards.
    const last = shaped.entries[shaped.entries.length - 1]!;
    expect(last.excerptOmitted).toBe(true);
    expect(last.testOutputExcerpt).toBe("");
    expect(shaped.note).toBe(
      `truncated, ${omitted} more excerpts; the full report is at /tmp/underworld.json`,
    );
    expect(shaped.warnings.some((w) => w.includes(`truncated, ${omitted} more excerpts`))).toBe(true);
    expect(before.length).toBe(10_000);
  });

  it("caps the baseline excerpt", () => {
    const report = underworldReport(1, 10);
    (report as { baseline?: unknown }).baseline = { passed: false, reason: "fail", excerpt: "e".repeat(5000) };
    const shaped = shapeReport(report, null);
    expect(shaped.baseline!.excerpt.endsWith("eee")).toBe(true);
    expect(shaped.baseline!.truncated).toBe(true);
  });
  it("bounds long messages, file lists and warnings when excerpts alone cannot fit it", () => {
    const report = underworldReport(40, 10);
    report.entries = report.entries.map((entry) => ({
      ...entry,
      message: "m".repeat(3000),
      llmReason: "r".repeat(3000),
      filesReverted: Array.from({ length: 200 }, (_, i) => `src/dir/file-${i}.ts`),
    }));
    report.warnings = Array.from({ length: 100 }, () => "w".repeat(1000));
    const shaped = shapeReport(report, "/tmp/underworld.json");
    expect(jsonBytes(shaped)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    expect(shaped.note).toContain("long fields shortened");
    expect(shaped.note).toContain("the full report is at /tmp/underworld.json");
    expect(shaped.totals.processed).toBe(40);
    expect(shaped.entries[0]!.filesReverted.length).toBe(10);
    expect(shaped.entries[0]!.filesRevertedOmitted).toBe(190);
    // The input keeps everything.
    expect(report.entries[0]!.filesReverted.length).toBe(200);
  });
  it("drops entries from the end, and says how many, when nothing else is enough", () => {
    const report = underworldReport(50, 10);
    report.entries = report.entries.map((entry) => ({
      ...entry,
      filesReverted: Array.from({ length: 10 }, (_, i) => `a-very-long-directory-name/${"d".repeat(200)}/file-${i}.ts`),
    }));
    const shaped = shapeReport(report, "/tmp/underworld.json");
    expect(jsonBytes(shaped)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    expect(shaped.entries.length).toBeLessThan(50);
    expect(shaped.note).toContain(`${50 - shaped.entries.length} entries omitted`);
    expect(shaped.entries.map((e) => e.sha)).toEqual(report.entries.slice(0, shaped.entries.length).map((e) => e.sha));
  });
});

function escapedWithTests(count: number, diffChars: number, codeChars: number): UnderworldReport {
  const report = underworldReport(count, 10);
  report.entries = report.entries.map((entry) => ({
    ...entry,
    message: `fix ${entry.sha.slice(0, 7)}\nlong body`,
    testContext: {
      sha: entry.sha,
      message: "m".repeat(1000),
      filesReverted: ["src/a.ts"],
      fixDiff: "d".repeat(diffChars),
      fixDiffTruncated: false,
      testCommand: "npm test",
      relatedTests: ["test/a.test.ts"],
    },
    suggestedTest: {
      path: "test/a.regression.test.ts",
      code: "c".repeat(codeChars),
      explanation: "Fails while the bug is present.",
      added: false as const,
      verification: "not-run" as const,
    },
  }));
  return report;
}

describe("shapeReport Test context and Suggested tests", () => {
  it("caps fixDiff at 2 KB with a truncated flag and shortens the context message", () => {
    const shaped = shapeReport(escapedWithTests(1, 5000, 100), "/tmp/r.json");
    const context = shaped.entries[0]!.testContext!;
    expect(context.fixDiff.length).toBeLessThanOrEqual(EXCERPT_MAX_CHARS + "…(truncated)".length);
    expect(context.fixDiff.endsWith("…(truncated)")).toBe(true);
    expect(context.fixDiffTruncated).toBe(true);
    expect(context.message.length).toBeLessThanOrEqual(201);
    expect(shaped.note).toBeUndefined();
    // A short diff is left alone.
    const small = shapeReport(escapedWithTests(1, 50, 100), null).entries[0]!.testContext!;
    expect(small.fixDiff).toBe("d".repeat(50));
    expect(small.fixDiffTruncated).toBe(false);
  });

  it("keeps suggested test code while the result fits", () => {
    const shaped = shapeReport(escapedWithTests(3, 100, 500), "/tmp/r.json");
    expect(shaped.entries.every((e) => e.suggestedTest!.code === "c".repeat(500))).toBe(true);
    expect(shaped.entries.every((e) => e.suggestedTest!.codeOmitted === undefined)).toBe(true);
  });

  it("drops suggestedTest.code first, from the last entry backwards, before any excerpt", () => {
    const report = escapedWithTests(30, 100, 8000);
    const shaped = shapeReport(report, "/tmp/underworld.json");
    expect(jsonBytes(shaped)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    const omitted = shaped.entries.filter((e) => e.suggestedTest!.codeOmitted === true);
    expect(omitted.length).toBeGreaterThan(0);
    const last = shaped.entries[shaped.entries.length - 1]!;
    expect(last.suggestedTest).toMatchObject({ code: "", codeOmitted: true, added: false, verification: "not-run" });
    // Entries keep their path and explanation; the first entries keep their code.
    expect(last.suggestedTest!.path).toBe("test/a.regression.test.ts");
    expect(shaped.entries[0]!.suggestedTest!.code).toBe("c".repeat(8000));
    // Test output was not touched, because dropping code was enough.
    expect(shaped.entries.every((e) => e.excerptOmitted !== true)).toBe(true);
    expect(shaped.note).toBe(
      `truncated, ${omitted.length} suggested test codes omitted; the full report is at /tmp/underworld.json`,
    );
    // The input keeps the full code.
    expect(report.entries[0]!.suggestedTest!.code.length).toBe(8000);
  });
});