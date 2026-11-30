import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveOptions } from "../src/config.js";
import { reportsDir as reportsDirFor } from "../src/home/layout.js";
import { rankHaunted } from "../src/haunted/rank-haunted.js";
import { readLatestReport, saveReport } from "../src/report/store.js";
import type { UnderworldReport } from "../src/report/types.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), name));
  tempDirs.push(dir);
  return dir;
}

const repos: TestRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

function fakeReport(repoDir: string, baseSha: string, over: Partial<UnderworldReport> = {}): UnderworldReport {  return {
    status: "ok",
    repo: repoDir,
    baseSha,
    confirmation: "rules",
    options: resolveOptions(),
    deps: { method: "none", workspace: false },
    warnings: [],
    entries: [],
    unguarded: [],
    rejected: [],
    llmErrors: [],
    totals: {
      commitsScanned: 1, candidates: 1, rejectedByLlm: 0, llmErrors: 0, unchecked: 0,
      staleCleaned: 0, processed: 0, escaped: 0, buried: 0, lost: 0, unguarded: 0,
    },
    droppedUnverified: [],
    ...over,
  };
}

describe("readLatestReport", () => {
  // Every public function takes the same `hadesHome`: the Hades home folder
  // itself. Reports live in `<hadesHome>/<repo-id>/reports/`.
  it("reports found false when there is no reports dir", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(repo);
    const hadesHome = tempDir("hades-home-");
    const latest = await readLatestReport(repo.dir, { hadesHome });
    expect(latest).toEqual({ found: false, warnings: [] });
  });

  it("ignores a report saved for another repo", async () => {
    const a = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    const b = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(a, b);
    const hadesHome = tempDir("hades-home-");
    await saveReport(fakeReport(a.dir, a.shas[0]!), { hadesHome });
    const latest = await readLatestReport(b.dir, { hadesHome });
    expect(latest.found).toBe(false);
  });

  it("skips an invalid file and reads the valid report", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(repo);
    const hadesHome = tempDir("hades-home-");
    const saved = await saveReport(fakeReport(repo.dir, repo.shas[0]!), { hadesHome });
    writeFileSync(path.join(path.dirname(saved), "bad.json"), "{not json");
    const latest = await readLatestReport(repo.dir, { hadesHome });
    expect(latest.found).toBe(true);
    if (latest.found) {
      expect(latest.path).toBe(saved);
      expect(latest.baseIsHead).toBe(true);
      expect(latest.headSha).toBe(repo.shas[0]);
    }
    expect(latest.warnings.some((w) => w.includes("bad.json"))).toBe(true);
  });

  it("drops SHAs from rewritten history and counts them in a warning", async () => {
    const fake = "c".repeat(40);
    const repo = makeRepo([
      { message: "init", files: { "a.txt": "1\n" } },
      { message: "fix thing", files: { "a.txt": "2\n" } },
    ]);
    repos.push(repo);
    const hadesHome = tempDir("hades-home-");
    const [first, second] = repo.shas as [string, string];
    await saveReport(
      fakeReport(repo.dir, second, {
        confirmation: "host",
        entries: [
          {
            sha: second, message: "fix thing", matchedRules: ["keyword"], llmReason: "chosen by the host",
            filesReverted: ["a.txt"], label: "escaped", testOutputExcerpt: "ok", durationMs: 1, runs: 1,
          },
          {
            sha: fake, message: "gone", matchedRules: [], llmReason: "x",
            filesReverted: [], label: "lost", lostReason: "revert did not apply",
            testOutputExcerpt: "", durationMs: 1, runs: 1,
          },
        ],
        unguarded: [{ sha: fake, message: "gone", matchedRules: [], llmReason: "y", files: [] }],
      }),
      { hadesHome },
    );
    const latest = await readLatestReport(repo.dir, { hadesHome });
    expect(latest.found).toBe(true);
    if (latest.found) {
      expect(latest.report.confirmation).toBe("host");
      expect(latest.report.entries.map((e) => e.sha)).toEqual([second]);
      expect(latest.report.unguarded).toEqual([]);
      expect(latest.report.totals.processed).toBe(1);
      expect(latest.report.totals.escaped).toBe(1);
      expect(first).toBeDefined();
    }
    expect(latest.warnings.some((w) => w.includes("dropped 2 item(s)"))).toBe(true);
  });

  it("reads an old report without confirmation as llm", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(repo);
    const hadesHome = tempDir("hades-home-");
    const reportsDir = path.join(hadesHome, "reports");
    mkdirSync(reportsDir, { recursive: true });
    const { confirmation: _dropped, ...old } = fakeReport(repo.dir, repo.shas[0]!);
    expect(_dropped).toBe("rules");
    writeFileSync(path.join(reportsDir, "old.json"), JSON.stringify(old));
    const latest = await readLatestReport(repo.dir, { hadesHome });
    expect(latest.found).toBe(true);
    if (latest.found) {
      // Before this spec resurrect always required an LLM.
      expect(latest.report.confirmation).toBe("llm");
      expect(latest.name).toBe("old.json");
      // The legacy report is still read, and was moved into this repo's folder.
      expect(path.dirname(latest.path)).toBe(reportsDirFor(hadesHome, repo.dir));
      expect(existsSync(path.join(reportsDir, "old.json"))).toBe(false);
      expect(typeof latest.savedAt).toBe("string");
      expect(latest.ageMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("round-trips one hadesHome through save, read and rankHaunted", async () => {
    const repo = makeRepo([
      { message: "fix crash in a", files: { "src/a.ts": "export const a = 1;\n" } },
      { message: "fix a again", files: { "src/a.ts": "export const a = 2;\n" } },
    ]);
    repos.push(repo);
    const hadesHome = tempDir("hades-home-");
    const [fixSha] = repo.shas as [string, string];
    const headSha = repo.shas[repo.shas.length - 1]!;
    const saved = await saveReport(
      fakeReport(repo.dir, headSha, {
        confirmation: "llm",
        entries: [
          {
            sha: fixSha, message: "fix crash in a", matchedRules: ["keyword"],
            llmReason: "looks like a bug fix", filesReverted: ["src/a.ts"],
            label: "escaped", testOutputExcerpt: "ok", durationMs: 1, runs: 1,
          },
        ],
      }),
      { hadesHome },
    );
    const latest = await readLatestReport(repo.dir, { hadesHome });
    expect(latest.found).toBe(true);
    if (latest.found) {
      expect(latest.path).toBe(saved);
    }
    const haunted = await rankHaunted(repo.dir, {}, { hadesHome });
    expect(haunted.report).toBe(path.basename(saved));
    expect(haunted.files.find((f) => f.path === "src/a.ts")?.escapedSouls).toEqual([fixSha]);
  });
});
