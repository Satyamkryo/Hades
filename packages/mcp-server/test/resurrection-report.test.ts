import { mkdtempSync, rmSync } from "node:fs";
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
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "resurrection_report",
        arguments: { repo: repo.dir },
      });
      expect(result.isError).toBeFalsy();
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
