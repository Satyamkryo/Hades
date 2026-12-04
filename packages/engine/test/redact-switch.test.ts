import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { judgmentsDir, verdictsDir } from "../src/home/layout.js";
import { judge } from "../src/review/judge.js";
import { readLatestReport, saveReport } from "../src/report/store.js";
import { redactUnderworldReport } from "../src/report/redact-report.js";
import type { UnderworldReport } from "../src/report/types.js";
import { makeSecretRedactor } from "../src/secrets/redact.js";
import { submitOmens } from "../src/review/submit.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("redact switch (Requirement 15)", () => {
  it("Judgment: a Slack-format key in diff, commit subject and Omen text is masked in page, Stored brief and verdict", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
    // Slack tokens are only known to the Shared helper (old redactSecrets had no Slack pattern).
    const slack = ["xox", "b-"].join("") + ["12345", "67890", "abc"].join("");
    const r = makeRepo([
      { message: ["use ", "token to retry"].join(""), files: { "calc.js": "a\nb\nc\n" } },
    ]);
    repos.push(r);
    // Second commit whose subject holds the Slack key.
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb2\nc\n");
    git(r.dir, "add", "-A");
    git(r.dir, "commit", "-q", "-m", ["fix with ", ""].join("") + slack);
    const headSha = git(r.dir, "rev-parse", "HEAD").trim();
    void headSha;
    // Working-tree diff holds the same key plus an exact env token.
    const exactToken = ["planted", "exact", "judge", "9f3a"].join("-") + "zz";
    writeFileSync(path.join(r.dir, "calc.js"), `a\nb changed ${slack}\n${exactToken}\n`);
    writeFileSync(path.join(r.dir, "other.js"), `x ${slack}\n`);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);

    const page = await judge(r.dir, { target: { kind: "uncommitted" } }, {
      hadesHome, host: null, llm: null, env: { GITHUB_TOKEN: exactToken },
    });
    if (page.empty) throw new Error("expected a page");
    expect(JSON.stringify(page)).not.toContain(slack);
    expect(JSON.stringify(page)).not.toContain(exactToken);
    expect(JSON.stringify(page)).toContain("***");

    const storedFile = path.join(judgmentsDir(hadesHome, r.dir), `${page.judgmentId}.json`);
    expect(readdirSync(path.dirname(storedFile))).toEqual([`${page.judgmentId}.json`]);
    const storedRaw = readFileSync(storedFile, "utf8");
    expect(storedRaw).not.toContain(slack);
    expect(storedRaw).not.toContain(exactToken);

    const omenText = ["check ", ""].join("") + slack;
    const result = await submitOmens(
      page.judgmentId,
      [{ file: "calc.js", lines: [2, 2], severity: "warning", title: omenText, explanation: omenText, quote: "b changed" }],
      ["walkthrough ", ""].join("") + slack,
      { hadesHome, env: { GITHUB_TOKEN: exactToken } },
    );
    expect(result.accepted).toHaveLength(1);
    const verdictFile = path.join(verdictsDir(hadesHome, r.dir), `${page.judgmentId}.json`);
    const verdictRaw = readFileSync(verdictFile, "utf8");
    expect(verdictRaw).not.toContain(slack);
    expect(JSON.stringify(result)).not.toContain(slack);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("Summoning: Stripe-format keys in excerpts are saved masked and old files are masked on read", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
    const stripe = ["sk", "_live_"].join("") + ["AbC123", "XyZ456", "7890ab"].join("");
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\n" } }]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const sha = r.shas[0]!;

    const redactor = makeSecretRedactor({});
    const report: UnderworldReport = {
      status: "ok",
      repo: r.dir,
      baseSha: sha,
      confirmation: "rules",
      options: { testCommand: "npm test", timeoutMs: 120_000, maxCommits: 500, maxLlmChecks: 50, extraTestPatterns: [], extraNonCodePatterns: [], installTimeoutMs: 600_000, alwaysInstall: false, excerptChars: 4000, rerunOnFail: 0, suggestTests: false, maxTestSuggestions: 5 },
      deps: { method: "none", workspace: false },
      warnings: [`warn ${stripe}`],
      baseline: { passed: true, excerpt: `base ${stripe} out` },
      entries: [{
        sha, message: "fix", matchedRules: ["keyword"], llmReason: "reason",
        filesReverted: ["calc.js"], label: "escaped", testOutputExcerpt: `out ${stripe} end`,
        durationMs: 1, runs: 1,
        testContext: { sha, message: `ctx ${stripe}`, filesReverted: ["calc.js"], fixDiff: `diff ${stripe}`, fixDiffTruncated: false, testCommand: "npm test", relatedTests: [] },
        suggestedTest: { path: "t.test.js", code: `code ${stripe}`, explanation: `why ${stripe}`, added: false, verification: "not-run" },
      }],
      unguarded: [],
      rejected: [],
      llmErrors: [],
      totals: { commitsScanned: 1, candidates: 1, rejectedByLlm: 0, llmErrors: 0, unchecked: 0, staleCleaned: 0, processed: 1, escaped: 1, buried: 0, lost: 0, unguarded: 0 },
      droppedUnverified: [],
    };
    const cleaned = redactUnderworldReport(report, redactor);
    const file = await saveReport(cleaned, { hadesHome });
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(stripe);
    expect(cleaned.entries[0]!.testOutputExcerpt).not.toContain(stripe);
    expect(cleaned.baseline!.excerpt).not.toContain(stripe);

    // Older report file written with the key unmasked is masked on read.
    const { reportsDir } = await import("../src/home/layout.js");
    const dir = reportsDir(hadesHome, r.dir);
    const legacyName = "legacy-unredacted-report.json";
    const legacy = {
      repo: r.dir, baseSha: sha, status: "ok",
      entries: [{ sha, label: "escaped", testOutputExcerpt: `old ${stripe}` }],
      unguarded: [], rejected: [], llmErrors: [],
      totals: { commitsScanned: 0, candidates: 0, rejectedByLlm: 0, llmErrors: 0, unchecked: 0, staleCleaned: 0, processed: 1, escaped: 1, buried: 0, lost: 0, unguarded: 0 },
      warnings: [`old ${stripe}`],
    };
    writeFileSync(path.join(dir, legacyName), JSON.stringify(legacy));
    // Make the legacy file newest.
    const now = new Date(Date.now() + 1000);
    const { utimesSync } = await import("node:fs");
    utimesSync(path.join(dir, legacyName), now, now);
    const latest = await readLatestReport(r.dir, { hadesHome });
    expect(latest.found).toBe(true);
    if (latest.found) {
      expect(JSON.stringify(latest.report)).not.toContain(stripe);
      expect(JSON.stringify(latest.warnings)).not.toContain(stripe);
    }
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
