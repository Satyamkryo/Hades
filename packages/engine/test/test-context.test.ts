import { afterEach, describe, expect, it } from "vitest";
import { gitCallCount } from "../src/git/exec.js";
import type { SummonEntry } from "../src/report/types.js";
import {
  buildTestContexts,
  cutText,
  headerPath,
  keepFiles,
  inSupportFolder,
  rankRelatedTests,
  splitShowRecords,
  stemOf,
} from "../src/summon/test-context.js";
import { makeRepo, type CommitSpec, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});
function repo(commits: CommitSpec[]): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  return r;
}
function entry(sha: string, files: string[], over: Partial<SummonEntry> = {}): SummonEntry {
  return {
    sha,
    message: `fix ${sha.slice(0, 7)}`,
    matchedRules: ["keyword"],
    llmReason: "x",
    filesReverted: files,
    label: "escaped",
    testOutputExcerpt: "TEST-OUTPUT-MARKER",
    durationMs: 1,
    runs: 1,
    ...over,
  };
}
const opts = { testCommand: "npm test", excerptChars: 4000, extraTestPatterns: [] as string[] };

describe("test context diff", () => {
  it("splits records and files, with quoted (unicode) paths, keeping reverted files only", async () => {
    const r = repo([
      { message: "init", files: { "src/é.ts": "export const e = 1;\n", "src/b.ts": "export const b = 1;\n" } },
      { message: "fix one", files: { "src/é.ts": "export const e = 2;\n", "src/b.ts": "export const b = 2;\n" } },
      { message: "fix two", files: { "src/b.ts": "export const b = 3;\n" } },
    ]);
    const before = gitCallCount();
    const out = await buildTestContexts(
      r.dir,
      r.shas[2]!,
      [entry(r.shas[1]!, ["src/é.ts"]), entry(r.shas[2]!, ["src/b.ts"])],
      opts,
    );
    expect(gitCallCount() - before).toBe(2);
    const one = out.get(r.shas[1]!)!;
    expect(one.fixDiff).toContain("export const e = 2;");
    expect(one.fixDiff).not.toContain("export const b");
    const two = out.get(r.shas[2]!)!;
    expect(two.fixDiff).toContain("+export const b = 3;");
    expect(two.fixDiff).not.toContain("const e");
    expect(two.testCommand).toBe("npm test");
    expect(two.filesReverted).toEqual(["src/b.ts"]);
    expect(two.message).toBe(`fix ${r.shas[2]!.slice(0, 7)}`);
  });

  it("omits Secret-file hunks and never includes test output", async () => {
    const marker = "HADES-SECRET-MARKER-123";
    const r = repo([
      { message: "init", files: { "src/credentials.ts": "export const k = 'old';\n", "src/a.ts": "const a = 1;\n" } },
      { message: "fix", files: { "src/credentials.ts": `export const k = '${marker}';\n`, "src/a.ts": "const a = 2;\n" } },
    ]);
    const out = await buildTestContexts(r.dir, r.shas[1]!, [entry(r.shas[1]!, ["src/credentials.ts", "src/a.ts"])], opts);
    const ctx = out.get(r.shas[1]!)!;
    expect(ctx.fixDiff).not.toContain(marker);
    expect(ctx.fixDiff).toContain("secret file omitted: src/credentials.ts");
    expect(ctx.fixDiff).toContain("+const a = 2;");
    expect(JSON.stringify(ctx)).not.toContain("TEST-OUTPUT-MARKER");
    expect(Object.keys(ctx).sort()).toEqual(
      ["filesReverted", "fixDiff", "fixDiffTruncated", "message", "relatedTests", "sha", "testCommand"].sort(),
    );
  });

  it("cuts the diff to excerptChars and reports truncation", async () => {
    const r = repo([
      { message: "init", files: { "src/a.ts": "const a = 1;\n" } },
      { message: "fix", files: { "src/a.ts": `const a = '${"x".repeat(500)}';\n` } },
    ]);
    const out = await buildTestContexts(r.dir, r.shas[1]!, [entry(r.shas[1]!, ["src/a.ts"])], {
      ...opts,
      excerptChars: 100,
    });
    const ctx = out.get(r.shas[1]!)!;
    expect(ctx.fixDiff.length).toBeLessThanOrEqual(100);
    expect(ctx.fixDiffTruncated).toBe(true);
  });

  it("makes no git call and returns nothing when no entry escaped", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "1\n" } }]);
    const before = gitCallCount();
    const out = await buildTestContexts(
      r.dir,
      r.shas[0]!,
      [entry(r.shas[0]!, ["a.txt"], { label: "buried" }), entry(r.shas[0]!, ["a.txt"], { label: "lost" })],
      opts,
    );
    expect(out.size).toBe(0);
    expect(gitCallCount() - before).toBe(0);
  });

  it("cutText never splits a surrogate pair", () => {
    const text = "ab😀cd";
    expect(cutText(text, 3)).toEqual({ text: "ab", truncated: true });
    expect(cutText(text, 4)).toEqual({ text: "ab😀", truncated: true });
    expect(cutText(text, 99)).toEqual({ text, truncated: false });
  });

  it("parses headers, including quoted ones, and records", () => {
    expect(headerPath("diff --git a/src/x.ts b/src/x.ts")).toBe("src/x.ts");
    expect(headerPath('diff --git "a/src/\\303\\251.ts" "b/src/\\303\\251.ts"')).toBe("src/é.ts");
    expect(headerPath('diff --git "a/q\\"x.ts" "b/q\\"x.ts"')).toBe('q"x.ts');
    const sha = "a".repeat(40);
    const other = "b".repeat(40);
    const records = splitShowRecords(`\x1e${sha}\n\ndiff --git a/f b/f\n+x\n\x1e${other}\n\ndiff --git a/g b/g\n+y\n`);
    expect([...records.keys()]).toEqual([sha, other]);
    expect(keepFiles(records.get(sha)!, ["f"])).toContain("+x");
    expect(keepFiles(records.get(sha)!, ["g"])).toBe("");
  });
});

describe("related tests", () => {
  it("ranks stem matches, then the same folder, then nearby test folders, ties by path, first 5", () => {
    const tests = [
      "src/zeta.test.ts", // same folder (2)
      "src/alpha.test.ts", // same folder (2)
      "test/parse.test.ts", // stem (1)
      "tests/other.test.ts", // nearby test folder of the parent (3)
      "src/test/helper.test.ts", // nearby test folder (3)
      "other/parse.spec.ts", // stem (1)
      "__tests__/x.test.ts", // nearby test folder of the parent (3)
      "src/m1.test.ts",
      "src/m2.test.ts",
    ];
    expect(rankRelatedTests(tests, ["src/parse.ts"])).toEqual([
      "other/parse.spec.ts",
      "test/parse.test.ts",
      "src/alpha.test.ts",
      "src/m1.test.ts",
      "src/m2.test.ts",
    ]);
  });

  it("uses the parent folder name as the stem of an index file", () => {
    expect(stemOf("src/plugin/duration/index.js")).toBe("duration");
    expect(stemOf("types/index.d.ts")).toBe("types");
    expect(stemOf("index.js")).toBe("index");
    expect(stemOf("src/parse.ts")).toBe("parse");
    const tests = ["test/plugin/duration.test.js", "test/index.test.js", "test/other.test.js"];
    expect(rankRelatedTests(tests, ["src/plugin/duration/index.js"])[0]).toBe("test/plugin/duration.test.js");
  });

  it("leaves out mocks, fixtures and helpers folders", () => {
    for (const p of ["test/__mocks__/parse.test.js", "test/__fixtures__/parse.test.js", "test/fixtures/parse.test.js", "test/helpers/parse.test.js", "test/Fixtures/parse.test.js"]) {
      expect(inSupportFolder(p)).toBe(true);
    }
    expect(inSupportFolder("test/parse.test.js")).toBe(false);
    expect(inSupportFolder("test/fixtures.test.js")).toBe(false);
    const tests = ["test/fixtures/parse.test.js", "test/helpers/parse.test.js", "test/__mocks__/parse.test.js", "test/parse.test.js"];
    expect(rankRelatedTests(tests, ["src/parse.js"])).toEqual(["test/parse.test.js"]);
  });

  it("matches short stems only on the whole name", () => {
    const tests = ["test/io.test.ts", "lib/ratio.test.ts"];
    expect(rankRelatedTests(tests, ["src/io.ts"])).toEqual(["test/io.test.ts"]);  });

  it("reads the tree once at the base, drops Secret files and uses extra patterns", async () => {
    const r = repo([
      {
        message: "init",
        files: {
          "src/parse.ts": "export const p = 1;\n",
          "test/parse.test.ts": "test('p');\n",
          "src/credentials.test.ts": "test('secret-named');\n",
          "checks/parse.check.js": "check('p');\n",
        },
      },
      { message: "fix", files: { "src/parse.ts": "export const p = 2;\n" } },
    ]);
    const before = gitCallCount();
    const plain = await buildTestContexts(r.dir, r.shas[0]!, [entry(r.shas[1]!, ["src/parse.ts"])], opts);
    expect(gitCallCount() - before).toBe(2);
    expect(plain.get(r.shas[1]!)!.relatedTests).toEqual(["test/parse.test.ts"]);
    const extra = await buildTestContexts(r.dir, r.shas[0]!, [entry(r.shas[1]!, ["src/parse.ts"])], {
      ...opts,
      extraTestPatterns: ["checks/**"],
    });
    expect(extra.get(r.shas[1]!)!.relatedTests).toEqual(["checks/parse.check.js", "test/parse.test.ts"]);
  });
});
