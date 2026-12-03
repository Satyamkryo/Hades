import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { omitSecretHunks } from "../src/classify/secret-hunks.js";
import { existingCommits } from "../src/git/verify-shas.js";
import { closingIssueNumbers } from "../src/history/closing-issues.js";
import { validateRepo } from "../src/repo/validate.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const dirs: string[] = [];
afterAll(() => {
  for (const r of repos) r.cleanup();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("closingIssueNumbers", () => {
  it("keeps valid references and drops #0 and unsafe integers", () => {
    expect(closingIssueNumbers("fixes #12, closes #7")).toEqual([7, 12]);
    expect(closingIssueNumbers("fix #0")).toEqual([]);
    expect(closingIssueNumbers("fix #99999999999999999999")).toEqual([]);
  });
});

describe("existingCommits spelling", () => {
  it("returns each supplied spelling, upper and lower case", async () => {
    const repo = makeRepo([{ message: "one", files: { "a.txt": "1" } }]);
    repos.push(repo);
    const lower = repo.shas[0]!;
    const upper = lower.toUpperCase();
    expect(await existingCommits(repo.dir, [lower])).toEqual(new Set([lower]));
    expect(await existingCommits(repo.dir, [upper])).toEqual(new Set([upper]));
    expect(await existingCommits(repo.dir, [lower, upper])).toEqual(new Set([lower, upper]));
  });
});

describe("omitSecretHunks with quoted paths", () => {
  it("omits a secret file whose quoted header holds octal escapes", () => {
    const diff = [
      'diff --git "a/caf\\303\\251/.env" "b/caf\\303\\251/.env"',
      "+TOKEN=abc",
      "diff --git a/src/x.ts b/src/x.ts",
      "+ok",
    ].join("\n");
    const { text, omitted } = omitSecretHunks(diff);
    expect(omitted).toEqual(["café/.env"]);
    expect(text).not.toContain("TOKEN=abc");
    expect(text).toContain("+ok");
  });
});

describe("validateRepo object format", () => {
  it("rejects SHA-256 repositories instead of reporting empty history", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hades-test-repo-"));
    dirs.push(dir);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_COMMON_DIR",
      "GIT_CEILING_DIRECTORIES",
    ] as const)
      delete env[name];
    execFileSync("git", ["init", "-q", "--object-format=sha256"], { cwd: dir, env });
    await expect(validateRepo(dir)).rejects.toThrow(/object format/i);
  });
});
