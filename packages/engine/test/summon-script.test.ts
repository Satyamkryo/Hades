import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { exitCodeFor, formatSummary, reportPath } from "../scripts/summon-format.js";
import { reportsDir } from "../src/home/layout.js";
import type { UnderworldReport } from "../src/index.js";

const sha = "a".repeat(40);
const totals = {
  commitsScanned: 3, candidates: 2, rejectedByLlm: 0, llmErrors: 0, unchecked: 0,
  staleCleaned: 0, processed: 1, escaped: 1, buried: 0, lost: 0, unguarded: 2,
};
const base = {
  repo: "/r", baseSha: sha, warnings: [], entries: [], unguarded: [], rejected: [],
  llmErrors: [], totals, options: { testCommand: "npm test", timeoutMs: 120000 }, droppedUnverified: [], deps: { method: "none", workspace: false },
} as unknown as UnderworldReport;

describe("summon script helpers", () => {
  it("prints test command and timeout in the header", () => {
    const okOut = formatSummary({ ...base, status: "ok" }).join("\n");
    expect(okOut).toContain("test command: npm test (default)");
    expect(okOut).toContain("timeout: 120s");
    expect(formatSummary({ ...base, status: "ok" }, { testCommand: true }).join("\n")).toContain("test command: npm test\n");
    expect(formatSummary({ ...base, status: "no-tests" }).join("\n")).toContain(
      "test command: none (no test script in package.json)",
    );
  });

  it("formats entries with short sha, files and lost reason", () => {
    const lines = formatSummary({
      ...base,
      status: "ok",
      entries: [
        { sha, message: "fix x\nbody", label: "lost", lostReason: "timeout", filesReverted: ["src/a.js"] },
      ],
    } as UnderworldReport);
    expect(lines.join("\n")).toContain("lost aaaaaaa fix x [reverted: src/a.js] (timeout)");
  });

  it("prints the no-tests line and baseline details", () => {
    expect(formatSummary({ ...base, status: "no-tests" }).join("\n")).toContain(
      "No test suite. 2 past fixes are unguarded.",
    );
    const out = formatSummary({
      ...base,
      status: "baseline-failed",
      baseline: { passed: false, reason: "tests fail", excerpt: "boom" },
    }).join("\n");
    expect(out).toContain("tests fail");
    expect(out).toContain("boom");
  });

  it("prints Test context and Suggested tests with the not-added note", () => {
    const entry = {
      sha, message: "fix x", label: "escaped", filesReverted: ["src/a.js"],
      testContext: {
        sha, message: "fix x", filesReverted: ["src/a.js"], fixDiff: "diff --git a/src/a.js b/src/a.js\n+ok",
        fixDiffTruncated: true, testCommand: "npm test", relatedTests: ["test/a.test.js"],
      },
      suggestedTest: {
        path: "test/a.regression.test.js", code: "test(1);\ntest(2);", explanation: "Fails with the bug.",
        added: false, verification: "not-run",
      },
    };
    const out = formatSummary({ ...base, status: "ok", entries: [entry] } as unknown as UnderworldReport).join("\n");
    expect(out).toContain("Test context for aaaaaaa fix x:");
    expect(out).toContain("related tests: test/a.test.js");
    expect(out).toContain("fix diff (truncated):");
    expect(out).toContain("Suggested test for aaaaaaa: test/a.regression.test.js (not added to the repo, not run)");
    expect(out).toContain("    test(2);");
    const none = formatSummary({ ...base, status: "ok", entries: [{ ...entry, testContext: undefined }] } as unknown as UnderworldReport).join("\n");
    expect(none).not.toContain("Test context");
  });
  it("maps status to exit code", () => {
    expect(exitCodeFor("ok")).toBe(0);
    expect(exitCodeFor("no-tests")).toBe(0);
    expect(exitCodeFor("baseline-failed")).toBe(2);
  });

  it("builds the report path and refuses one inside the repo", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hades-report-path-"));
    try {
      const home = path.join(root, "home");
      const hadesHome = path.join(home, ".hades");
      const proj = path.join(root, "work", "proj");
      fs.mkdirSync(proj, { recursive: true });
      fs.mkdirSync(path.join(home, "repo"), { recursive: true });
      const p = reportPath(proj, sha, new Date("2024-01-02T03:04:05.678Z"), hadesHome);
      expect(p).toBe(
        path.join(reportsDir(hadesHome, proj), "proj-aaaaaaa-2024-01-02T03-04-05-678Z.json"),
      );
      expect(() => reportPath(home, sha, new Date(), hadesHome)).toThrow(/Refusing/);
      expect(() => reportPath(home, sha, new Date(), path.join(home, "..reports"))).toThrow(/Refusing/);
      expect(() => reportPath(path.join(home, "repo"), sha, new Date(), hadesHome)).not.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });  it("rejects destinations reached through an existing symlink ancestor", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hades-report-path-"));
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    fs.mkdirSync(repo);
    fs.mkdirSync(home);
    try {
      fs.symlinkSync(repo, path.join(home, ".hades"), "junction");
      expect(() => reportPath(repo, sha, new Date(), path.join(home, ".hades"))).toThrow(/Refusing/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
