import { readdirSync } from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { HadesConfigError } from "../src/errors.js";
import { gitCallCount } from "../src/git/exec.js";
import { listCandidates } from "../src/history/list-candidates.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
function repo(commits: Parameters<typeof makeRepo>[0]): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  return r;
}
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

function summonDirs(): string[] {
  return readdirSync(os.tmpdir()).filter((n) => n.startsWith("hades-summon-"));
}

function worktreeCount(dir: string): number {
  return git(dir, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree ")).length;
}

const fixFiles = (tag: string) => ({
  "src/a.ts": `const ${tag} = 1;\n`,
  "src/a.test.ts": `test("${tag}");\n`,
  "README.md": `# ${tag}\n`,
});

describe("listCandidates", () => {
  it("rejects strict options and bad repos with HadesConfigError before any git call", async () => {
    const before = gitCallCount();
    await expect(listCandidates("relative/path", {})).rejects.toBeInstanceOf(HadesConfigError);
    const r = repo([{ message: "init", files: { "a.txt": "hi\n" } }]);
    await expect(listCandidates(r.dir, { maxCommits: -1 })).rejects.toBeInstanceOf(
      HadesConfigError,
    );
    await expect(
      listCandidates(r.dir, { nope: 1 } as unknown as { maxCommits?: number }),
    ).rejects.toBeInstanceOf(HadesConfigError);
    await expect(listCandidates(r.dir, { maxCommits: 1.5 })).rejects.toBeInstanceOf(
      HadesConfigError,
    );
    expect(gitCallCount()).toBe(before);
  });

  it("returns an empty list with null headSha for an empty repo", async () => {
    const r = makeRepo([]);
    repos.push(r);
    const list = await listCandidates(r.dir);
    expect(list.headSha).toBeNull();
    expect(list.repo).toBe(r.dir);
    expect(list.commitsScanned).toBe(0);
    expect(list.candidates).toEqual([]);
    expect(list.warnings).toEqual([]);
  });

  it("uses diff-review mode for a small history and classifies files", async () => {
    const r = repo([
      { message: "init", files: { "src/a.ts": "const x = 1;\n" } },
      { message: "fix the crash on empty input", files: fixFiles("v2") },
    ]);
    const list = await listCandidates(r.dir);
    expect(list.mode).toBe("diff-review");
    expect(list.headSha).toBe(r.shas[r.shas.length - 1]);
    // The root commit has no parent and is never scanned.
    expect(list.commitsScanned).toBe(1);
    // Every scanned commit is a Candidate in diff-review mode.
    expect(list.candidates.map((c) => c.sha)).toEqual(r.shas.slice(1));
    const fix = list.candidates[0]!;
    expect(fix.message).toBe("fix the crash on empty input");
    expect(fix.matchedRules).toContain("keyword");
    expect(fix.files.sort()).toEqual(["README.md", "src/a.test.ts", "src/a.ts"]);
    expect(fix.wouldRevert).toEqual(["src/a.ts"]);
    expect(fix.skippedTests).toEqual(["src/a.test.ts"]);
    expect(fix.skippedNonCode).toEqual(["README.md"]);
  });

  it("marks Candidates with nothing to revert", async () => {
    const r = repo([
      { message: "init", files: { "src/a.ts": "const x = 1;\n" } },
      { message: "fix the crash on empty input", files: fixFiles("v2") },
      { message: "fix the docs typo", files: { "README.md": "# docs\n" } },
      { message: "fix the flaky test", files: { "src/a.test.ts": "test('flaky');\n" } },
    ]);
    const list = await listCandidates(r.dir);
    const byMessage = new Map(list.candidates.map((c) => [c.message, c]));
    expect(byMessage.get("fix the crash on empty input")).toMatchObject({ nothingToRevert: false });
    expect(byMessage.get("fix the docs typo")).toMatchObject({ nothingToRevert: true, wouldRevert: [] });
    expect(byMessage.get("fix the flaky test")).toMatchObject({ nothingToRevert: true, wouldRevert: [] });
  });
  it("uses message mode for a large history and lists only matched fixes", async () => {
    const specs = Array.from({ length: 55 }, (_, i) => ({
      message: i === 10 || i === 30 || i === 50 ? `fix thing ${i}` : `chore step ${i}`,
      files: { [`n${i}.c`]: `int f${i}(void) { return ${i}; }\n` },
    }));
    const r = repo(specs);
    const list = await listCandidates(r.dir);
    expect(list.mode).toBe("message");
    // The root commit (spec 0, a chore) has no parent and is never scanned.
    expect(list.commitsScanned).toBe(54);
    // Newest first, only the three fixes.
    expect(list.candidates.map((c) => c.message)).toEqual([
      "fix thing 50",
      "fix thing 30",
      "fix thing 10",
    ]);
    for (const c of list.candidates) {
      expect(c.matchedRules).toContain("keyword");
      expect(c.wouldRevert).toHaveLength(1);
    }
  });

  it("honours extra test and non-code patterns", async () => {
    const r = repo([
      { message: "init", files: { "a.txt": "hi\n" } },
      { message: "fix it", files: { "app.log": "log\n", "src/a.ts": "const x = 1;\n" } },
    ]);
    const list = await listCandidates(r.dir, { extraNonCodePatterns: ["*.log"] });
    const fix = list.candidates.find((c) => c.message === "fix it")!;
    expect(fix.skippedNonCode).toEqual(["app.log"]);
    expect(fix.wouldRevert).toEqual(["src/a.ts"]);
  });

  it("shows a rename as delete + add", async () => {
    const r = repo([
      { message: "init", files: { "old.ts": "const x = 1;\n" } },
      { message: "fix the name", files: { "old.ts": null, "new.ts": "const x = 1;\n" } },
    ]);
    const list = await listCandidates(r.dir);
    const fix = list.candidates.find((c) => c.message === "fix the name")!;
    expect(fix.files.sort()).toEqual(["new.ts", "old.ts"]);
    expect(fix.wouldRevert.sort()).toEqual(["new.ts", "old.ts"]);
  });

  it("keeps paths with spaces and unicode exact", async () => {
    const name = "my dir/fïle ✓.ts";
    const r = repo([
      { message: "init", files: { "a.txt": "hi\n" } },
      { message: "fix unicode name", files: { [name]: "const x = 1;\n" } },
    ]);
    const list = await listCandidates(r.dir);
    const fix = list.candidates.find((c) => c.message === "fix unicode name")!;
    expect(fix.files).toEqual([name]);
    expect(fix.wouldRevert).toEqual([name]);
  });

  it("uses the same git calls for 1, 10 and 50 commits", async () => {
    const counts: number[] = [];
    for (const n of [1, 10, 50]) {
      const specs = [
        { message: "init", files: { "a.txt": "init\n" } },
        ...Array.from({ length: n }, (_, i) => ({
          message: `fix ${i}`,
          files: { "a.txt": `${i}\n` },
        })),
      ];
      const r = repo(specs);
      const before = gitCallCount();
      const list = await listCandidates(r.dir);
      counts.push(gitCallCount() - before);
      expect(list.candidates).toHaveLength(n);
    }
    // 3 validateRepo calls + scan + one files log + one SHA check = 6,
    // constant no matter how many commits are scanned.
    expect(counts).toEqual([6, 6, 6]);
  });

  it("creates no worktree and writes no file", async () => {
    const r = repo([
      { message: "init", files: { "src/a.ts": "const x = 1;\n" } },
      { message: "fix it", files: { "src/a.ts": "const x = 2;\n" } },
    ]);
    const beforeTmp = summonDirs();
    const beforeWt = worktreeCount(r.dir);
    const beforeStatus = git(r.dir, "status", "--porcelain");
    await listCandidates(r.dir);
    expect(summonDirs()).toEqual(beforeTmp);
    expect(worktreeCount(r.dir)).toBe(beforeWt);
    expect(git(r.dir, "status", "--porcelain")).toBe(beforeStatus);
  });
});
