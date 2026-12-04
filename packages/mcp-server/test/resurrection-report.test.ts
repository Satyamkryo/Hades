import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveReport, type UnderworldReport } from "@hades/engine";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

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

function fixtureRepo() {
  const repo = makeRepo([
    { message: "fix crash in a", files: { "src/a.ts": "export const a = 1;\n" } },
    { message: "fix a again", files: { "src/a.ts": "export const a = 2;\n" } },
  ]);
  repos.push(repo);
  return repo;
}

function fixtureReport(repoDir: string, baseSha: string): UnderworldReport {
  return {
    status: "ok",
    repo: repoDir,
    baseSha,
    confirmation: "rules",
    options: {
      testCommand: "npm test",
      timeoutMs: 120_000,
      maxCommits: 500,
      maxLlmChecks: 50,
      extraTestPatterns: [],
      extraNonCodePatterns: [],
      installTimeoutMs: 600_000,
      alwaysInstall: false,
      excerptChars: 4000,
      rerunOnFail: 0,
      suggestTests: false,
      maxTestSuggestions: 5,
    },
    deps: { method: "none", workspace: false },
    warnings: [],
    entries: [],
    unguarded: [],
    rejected: [],
    llmErrors: [],
    totals: {
      commitsScanned: 2,
      candidates: 1,
      rejectedByLlm: 0,
      llmErrors: 0,
      unchecked: 0,
      staleCleaned: 0,
      processed: 0,
      escaped: 0,
      buried: 0,
      lost: 0,
      unguarded: 0,
    },
    droppedUnverified: [],
  };
}

/** Relative path -> type/size/mtime for every entry under `root`; missing root is `<missing>`. */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out[childRel] = "dir";
        walk(full, childRel);
      } else {
        const st = statSync(full);
        out[childRel] = `${st.size}:${st.mtimeMs}`;
      }
    }
  };
  try {
    walk(root, "");
  } catch {
    return { "<missing>": "" };
  }
  return out;
}

/** HEAD, status, index bytes and index mtime. `status` runs with optional locks off. */
function repoSnapshot(repo: string): { head: string; status: string; index: string; indexMtimeMs: number } {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  const git = (args: string[]): string => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  const indexPath = path.join(repo, ".git", "index");
  return {
    head: git(["rev-parse", "HEAD"]).trim(),
    status: git(["--no-optional-locks", "status", "--porcelain=v2", "-z"]),
    index: readFileSync(indexPath).toString("base64"),
    indexMtimeMs: statSync(indexPath).mtimeMs,
  };
}

describe("resurrection_report", () => {
  it("says no Summoning has been run when there is no report", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "resurrection_report",
        arguments: { repo: repo.dir },
      });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as { found: boolean };
      expect(data.found).toBe(false);
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toMatch(/no Summoning has been run/i);
    } finally {
      await close();
    }
  });

  it("returns the saved report with The Underworld path", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    const headSha = repo.shas[repo.shas.length - 1]!;
    const fixSha = repo.shas[0]!;
    const report = fixtureReport(repo.dir, headSha);
    report.entries = [
      {
        sha: fixSha,
        message: "fix crash in a",
        matchedRules: ["keyword"],
        llmReason: "not checked: no LLM configured",
        filesReverted: ["src/a.ts"],
        label: "escaped",
        testOutputExcerpt: "ok",
        durationMs: 1,
        runs: 1,
      },
    ];
    const saved = await saveReport(report, { hadesHome: home });
    const reportsDir = path.dirname(saved);
    const before = readdirSync(reportsDir).sort();
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "resurrection_report",
        arguments: { repo: repo.dir },
      });
      expect(result.isError).toBeFalsy();
      // Reading the report never writes a new one.
      expect(readdirSync(reportsDir).sort()).toEqual(before);
      const data = result.structuredContent as {
        found: boolean;
        path: string;
        confirmation: string;
        entries: Array<{ sha: string }>;
      };
      expect(data.found).toBe(true);
      expect(data.path).toBe(saved);
      expect(data.confirmation).toBe("rules");
      expect(data.entries.map((e) => e.sha)).toEqual([fixSha]);
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toContain("The Underworld report:");
      expect(text).toContain(saved);
    } finally {
      await close();
    }
  });

  it("does not change the Repo or the Hades home", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    const headSha = repo.shas[repo.shas.length - 1]!;
    await saveReport(fixtureReport(repo.dir, headSha), { hadesHome: home });
    const { client, close } = await connect({ hadesHome: home });
    try {
      const repoBefore = repoSnapshot(repo.dir);
      const homeBefore = snapshotTree(home);
      const result = await client.callTool({
        name: "resurrection_report",
        arguments: { repo: repo.dir },
      });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { found: boolean }).found).toBe(true);
      expect(repoSnapshot(repo.dir)).toEqual(repoBefore);
      expect(snapshotTree(home)).toEqual(homeBefore);
    } finally {
      await close();
    }
  });

  it("ignores a report saved for another repo", async () => {
    const a = fixtureRepo();
    const b = makeRepo([{ message: "init", files: { "src/b.ts": "x\n" } }]);
    repos.push(b);
    const home = tempDir("hades-home-");
    await saveReport(fixtureReport(a.dir, a.shas[a.shas.length - 1]!), { hadesHome: home });
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "resurrection_report",
        arguments: { repo: b.dir },
      });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { found: boolean }).found).toBe(false);
    } finally {
      await close();
    }
  });

  it("rejects invalid input", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      expect(
        (await client.callTool({ name: "resurrection_report", arguments: {} })).isError,
      ).toBe(true);
      expect(
        (await client.callTool({ name: "resurrection_report", arguments: { repo: 42 } })).isError,
      ).toBe(true);
      expect(
        (
          await client.callTool({
            name: "resurrection_report",
            arguments: { repo: repo.dir, extra: 1 },
          })
        ).isError,
      ).toBe(true);
    } finally {
      await close();
    }
  });
});

describe("resurrection_report suggested tests", () => {
  it("returns Test context and Suggested tests of Escaped souls, with the reminder line", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    const headSha = repo.shas[repo.shas.length - 1]!;
    const fixSha = repo.shas[0]!;
    const report = fixtureReport(repo.dir, headSha);
    report.entries = [
      {
        sha: fixSha,
        message: "fix crash in a",
        matchedRules: ["keyword"],
        llmReason: "not checked: no LLM configured",
        filesReverted: ["src/a.ts"],
        label: "escaped",
        testOutputExcerpt: "ok",
        durationMs: 1,
        runs: 1,
        testContext: {
          sha: fixSha,
          message: "fix crash in a",
          filesReverted: ["src/a.ts"],
          fixDiff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
          fixDiffTruncated: false,
          testCommand: "npm test",
          relatedTests: ["test/a.test.ts"],
        },
        suggestedTest: {
          path: "test/a.regression.test.ts",
          code: "test('a');\n",
          explanation: "Fails with the bug.",
          added: false,
          verification: "not-run",
        },
      },
    ];
    await saveReport(report, { hadesHome: home });
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "resurrection_report", arguments: { repo: repo.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        entries: Array<{ testContext?: { relatedTests: string[] }; suggestedTest?: { path: string; added: boolean; code: string } }>;
      };
      expect(data.entries[0]!.testContext?.relatedTests).toEqual(["test/a.test.ts"]);
      expect(data.entries[0]!.suggestedTest).toMatchObject({ path: "test/a.regression.test.ts", added: false, code: "test('a');\n" });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toContain("suggested test: test/a.regression.test.ts");
      expect(text).toContain("Hades shows suggested tests; it never adds them to your repo.");
    } finally {
      await close();
    }
  });
});