import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  JudgmentParseError,
  buildDiffFiles,
  parseCombinedDiff,
  parseHunks,
  splitCombinedDiff,
  type DiffFile,
} from "../src/review/diff-parse.js";
import { reviewGit, withIndexCopy } from "../src/review/git-read.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

function repo(commits: Parameters<typeof makeRepo>[0]): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  git(r.dir, "config", "core.symlinks", "false");
  return r;
}

function write(dir: string, file: string, content: string | Buffer): void {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
}

/** The design's diff command, the real thing: the parser is tested on real git output. */
async function designDiff(dir: string, args: string[], indexFile?: string): Promise<string> {
  const result = await reviewGit(
    dir,
    [
      "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false",
      "diff", "--raw", "--numstat", "-p", "-z", "-M", "-C", "--no-abbrev", "--unified=3",
      "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/",
      ...args,
    ],
    indexFile === undefined ? {} : { indexFile },
  );
  return result.stdout;
}

const staged = (dir: string): Promise<string> => designDiff(dir, ["--cached", "HEAD", "--"]);

function byPath(files: DiffFile[], p: string): DiffFile {
  const f = files.find((x) => x.path === p);
  if (f === undefined) throw new Error(`no ${p} in ${files.map((x) => x.path).join(", ")}`);
  return f;
}

const linesOf = (f: DiffFile): string[] =>
  f.hunks.flatMap((h) => h.lines).map((l) => `${l.kind[0]}:${l.text}`);

describe("parseCombinedDiff on real git output", () => {
  it("reads nothing as no files", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "a\n" } }]);
    expect(parseCombinedDiff(await staged(r.dir))).toEqual([]);
    expect(parseCombinedDiff("")).toEqual([]);
  });

  it("reads a modified file: counts, hunk header, numbered lines and function context", async () => {
    const body = ["function top() {", "  one();", "  two();", "  three();", "  four();", "  five();", "  six();", "}"];
    const r = repo([{ message: "init", files: { "src/a.ts": `${body.join("\n")}\n` } }]);
    write(r.dir, "src/a.ts", `${[...body.slice(0, 3), "  THREE();", ...body.slice(4), "  seven();"].join("\n")}\n`);
    git(r.dir, "add", "-A");
    const files = parseCombinedDiff(await staged(r.dir));
    expect(files).toHaveLength(1);
    const f = files[0]!;
    expect(f).toMatchObject({ path: "src/a.ts", status: "modified", additions: 2, deletions: 1 });
    expect(f.previousPath).toBeUndefined();
    expect(f.hunks).toHaveLength(1);
    const h = f.hunks[0]!;
    expect(h).toMatchObject({ baseStart: 1, baseLines: 8, newStart: 1, newLines: 9 });
    expect(h.lines.find((l) => l.kind === "deleted")).toEqual({ kind: "deleted", text: "  three();", base: 4 });
    expect(h.lines.find((l) => l.kind === "added")).toEqual({ kind: "added", text: "  THREE();", new: 4 });
    expect(h.lines[0]).toEqual({ kind: "context", text: "function top() {", base: 1, new: 1 });
    expect(h.lines.at(-1)).toEqual({ kind: "added", text: "  seven();", new: 9 });
  });

  it("reads a rename with an edit: previous path, new path, counts and hunk", async () => {
    const lines = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
    const r = repo([{ message: "init", files: { "old/a.txt": `${lines.join("\n")}\n` } }]);
    git(r.dir, "mv", "old/a.txt", "moved-b.txt");
    write(r.dir, "moved-b.txt", `${["one", "two", "THREE", ...lines.slice(3)].join("\n")}\n`);
    git(r.dir, "add", "-A");
    const f = byPath(parseCombinedDiff(await staged(r.dir)), "moved-b.txt");
    expect(f).toMatchObject({ status: "renamed", previousPath: "old/a.txt", additions: 1, deletions: 1 });
    expect(linesOf(f)).toContain("d:three");
    expect(linesOf(f)).toContain("a:THREE");
  });

  it("reads a pure rename (no hunks)", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "same\ncontent\nhere\n" } }]);
    git(r.dir, "mv", "a.txt", "b.txt");
    const files = parseCombinedDiff(await staged(r.dir));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "b.txt", previousPath: "a.txt", status: "renamed", hunks: [], additions: 0, deletions: 0 });
  });

  it("reads a copy", async () => {
    const lines = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
    const r = repo([{ message: "init", files: { "a.txt": `${lines.join("\n")}\n` } }]);
    write(r.dir, "b.txt", `${lines.join("\n")}\nnine\n`); // a copy of a.txt with one more line
    write(r.dir, "a.txt", `${lines.join("\n")}\nchanged\n`); // the source is modified too, so -C sees it
    git(r.dir, "add", "-A");
    const files = parseCombinedDiff(await staged(r.dir));
    const copy = byPath(files, "b.txt");
    expect(copy).toMatchObject({ status: "copied", previousPath: "a.txt", additions: 1, deletions: 0 });
    expect(byPath(files, "a.txt").status).toBe("modified");
  });

  it("reads a binary file: status binary, zero counts, no hunks", async () => {
    const r = repo([{ message: "init", files: { "bin.dat": Buffer.from([0, 1, 2, 3, 0, 255]) } }]);
    write(r.dir, "bin.dat", Buffer.from([0, 1, 2, 9, 0, 255, 7]));
    write(r.dir, "new.dat", Buffer.from([0, 0, 0, 1]));
    git(r.dir, "add", "-A");
    const files = parseCombinedDiff(await staged(r.dir));
    for (const f of files) expect(f).toMatchObject({ status: "binary", additions: 0, deletions: 0, hunks: [] });
    expect(files.map((f) => f.path)).toEqual(["bin.dat", "new.dat"]);
  });

  it("reads deleted files: the Base-side path and the removed lines as Base-side hunks", async () => {
    const r = repo([{ message: "init", files: { "gone.txt": "x\ny\n", "keep.txt": "k\n" } }]);
    git(r.dir, "rm", "-q", "gone.txt");
    const f = parseCombinedDiff(await staged(r.dir))[0]!;
    expect(f).toMatchObject({ path: "gone.txt", status: "deleted", additions: 0, deletions: 2 });
    expect(f.hunks[0]).toMatchObject({ baseStart: 1, baseLines: 2, newStart: 0, newLines: 0 });
    expect(f.hunks[0]!.lines).toEqual([
      { kind: "deleted", text: "x", base: 1 },
      { kind: "deleted", text: "y", base: 2 },
    ]);
  });

  it("reads an added file with new-side numbering from 1", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "a\n" } }]);
    write(r.dir, "fresh.txt", "p\nq\nr\n");
    git(r.dir, "add", "-A");
    const f = parseCombinedDiff(await staged(r.dir))[0]!;
    expect(f).toMatchObject({ path: "fresh.txt", status: "added", additions: 3 });
    expect(f.hunks[0]).toMatchObject({ baseStart: 0, baseLines: 0, newStart: 1, newLines: 3 });
    expect(f.hunks[0]!.lines.map((l) => l.new)).toEqual([1, 2, 3]);
  });

  it("reads a mode change as a file with no hunks and a modeChange", async () => {
    const r = repo([{ message: "init", files: { "run.sh": "echo hi\n" } }]);
    git(r.dir, "update-index", "--chmod=+x", "run.sh");
    const f = parseCombinedDiff(await staged(r.dir))[0]!;
    expect(f).toMatchObject({ path: "run.sh", status: "modified", hunks: [], modeChange: { from: "100644", to: "100755" } });
  });

  it("reads a mode change together with an edit", async () => {
    const r = repo([{ message: "init", files: { "run.sh": "echo hi\n" } }]);
    write(r.dir, "run.sh", "echo bye\n");
    git(r.dir, "add", "run.sh");
    git(r.dir, "update-index", "--chmod=+x", "run.sh");
    const f = parseCombinedDiff(await staged(r.dir))[0]!;
    expect(f.modeChange).toEqual({ from: "100644", to: "100755" });
    expect(linesOf(f)).toEqual(["d:echo hi", "a:echo bye"]);
  });

  it("reads submodules with the old and new commit, and no content", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "a\n" } }]);
    const one = "1".repeat(40);
    const two = "2".repeat(40);
    const three = "3".repeat(40); // not equal to `one`, so -C does not see sub2 as a copy of sub
    git(r.dir, "update-index", "--add", "--cacheinfo", `160000,${one},sub`);
    git(r.dir, "commit", "-q", "-m", "add submodule");
    git(r.dir, "update-index", "--cacheinfo", `160000,${two},sub`);
    git(r.dir, "update-index", "--add", "--cacheinfo", `160000,${three},sub2`);
    const files = parseCombinedDiff(await staged(r.dir));
    expect(byPath(files, "sub")).toMatchObject({ status: "submodule", hunks: [], submodule: { from: one, to: two } });
    expect(byPath(files, "sub2")).toMatchObject({ status: "submodule", hunks: [], submodule: { from: null, to: three } });
    git(r.dir, "update-index", "--force-remove", "sub");
    expect(byPath(parseCombinedDiff(await staged(r.dir)), "sub").submodule).toEqual({ from: one, to: null });
  });

  it("reads a tracked symlink with its target, never following it, and a type change", async () => {
    const r = repo([{ message: "init", files: { "file.txt": "plain\n" } }]);
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: r.dir, input: "../target/path", encoding: "utf8" }).trim();
    git(r.dir, "update-index", "--add", "--cacheinfo", `120000,${blob},link`);
    git(r.dir, "update-index", "--cacheinfo", `120000,${blob},file.txt`); // file -> link (type change)
    const files = parseCombinedDiff(await staged(r.dir));
    expect(byPath(files, "link")).toMatchObject({ status: "added", symlink: { target: "../target/path" } });
    const changed = byPath(files, "file.txt");
    expect(changed).toMatchObject({ status: "modified", modeChange: { from: "100644", to: "120000" }, symlink: { target: "../target/path" } });
    expect(linesOf(changed)).toEqual(["d:plain", "a:../target/path"]); // both sections joined
    expect(files).toHaveLength(2);
  });

  it("strips CR from CRLF lines, sets crlf, and counts the CR as part of no line", async () => {
    const r = repo([{ message: "init", files: { "w.txt": "a\r\nb\r\n", "u.txt": "a\nb\n" } }]);
    write(r.dir, "w.txt", "a\r\nB\r\n");
    write(r.dir, "u.txt", "a\nB\n");
    git(r.dir, "add", "-A");
    const files = parseCombinedDiff(await staged(r.dir));
    const w = byPath(files, "w.txt");
    expect(w.crlf).toBe(true);
    expect(linesOf(w)).toEqual(["c:a", "d:b", "a:B"]);
    expect(w.hunks.flatMap((h) => h.lines).some((l) => l.text.includes("\r"))).toBe(false);
    expect(byPath(files, "u.txt").crlf).toBeUndefined();
  });

  it("reads 'no newline at end of file' markers for each side", async () => {
    const r = repo([{ message: "init", files: { "n.txt": "last", "m.txt": "x\nlast", "k.txt": "x\ny\n" } }]);
    write(r.dir, "n.txt", "last2"); // both sides lack the newline
    write(r.dir, "m.txt", "x\nlast\n"); // only the base side lacks it
    write(r.dir, "k.txt", "x\ny\nz"); // only the new side lacks it
    git(r.dir, "add", "-A");
    const files = parseCombinedDiff(await staged(r.dir));
    expect(byPath(files, "n.txt").hunks[0]!.noNewlineAtEnd).toEqual({ base: true, new: true });
    expect(byPath(files, "m.txt").hunks[0]!.noNewlineAtEnd).toEqual({ base: true });
    expect(byPath(files, "k.txt").hunks[0]!.noNewlineAtEnd).toEqual({ new: true });
    expect(linesOf(byPath(files, "n.txt"))).toEqual(["d:last", "a:last2"]);
  });

  it("reads paths with spaces, non-ASCII characters and folders", async () => {
    const r = repo([{ message: "init", files: { "with space.txt": "y\n", "café ü.txt": "x\n", "dir one/inner file.ts": "i\n" } }]);
    write(r.dir, "with space.txt", "y2\n");
    write(r.dir, "café ü.txt", "x\nz\n");
    write(r.dir, "dir one/inner file.ts", "i2\n");
    write(r.dir, "新しい.txt", "n\n");
    git(r.dir, "add", "-A");
    const files = parseCombinedDiff(await staged(r.dir));
    expect(files.map((f) => f.path).sort()).toEqual(["café ü.txt", "dir one/inner file.ts", "with space.txt", "新しい.txt"]);
    expect(linesOf(byPath(files, "with space.txt"))).toEqual(["d:y", "a:y2"]);
  });

  it("reads the working-tree diff (with an index copy) including a conflict", async () => {
    const r = repo([{ message: "init", files: { "f.txt": "base\n" } }]);
    git(r.dir, "checkout", "-q", "-b", "side");
    write(r.dir, "f.txt", "side\n");
    git(r.dir, "commit", "-qam", "side");
    git(r.dir, "checkout", "-q", "-");
    write(r.dir, "f.txt", "main\n");
    git(r.dir, "commit", "-qam", "main");
    expect(() => git(r.dir, "merge", "side")).toThrow(); // conflict
    const out = await withIndexCopy(r.dir, (indexFile) => designDiff(r.dir, ["HEAD", "--"], indexFile));
    const f = parseCombinedDiff(out)[0]!;
    expect(f.path).toBe("f.txt");
    expect(linesOf(f)).toEqual(["a:<<<<<<< HEAD", "c:main", "a:=======", "a:side", "a:>>>>>>> side"]);
  });

  it("does not split a section at diff-header text inside content", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "a\n" } }]);
    write(r.dir, "doc.txt", "diff --git a/x b/x\n+diff --git a/y b/y\n-diff --git a/z b/z\n@@ -1 +1 @@\n a\u2028diff --git a/w b/w\n");
    git(r.dir, "add", "-A");
    const files = parseCombinedDiff(await staged(r.dir));
    expect(files).toHaveLength(1);
    expect(linesOf(files[0]!)).toEqual([
      "a:diff --git a/x b/x",
      "a:+diff --git a/y b/y",
      "a:-diff --git a/z b/z",
      "a:@@ -1 +1 @@",
      "a: a\u2028diff --git a/w b/w",
    ]);
  });

  it("marks an unmerged record from git (hand-written: plain `git diff` prints U)", () => {
    const sha = "a".repeat(40);
    const out =
      `:000000 000000 ${"0".repeat(40)} ${"0".repeat(40)} U\0f.txt\0` +
      `0\t0\tf.txt\0\0diff --git a/f.txt b/f.txt\nindex ${sha.slice(0, 7)}..${sha.slice(0, 7)} 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n`;
    expect(parseCombinedDiff(out)[0]).toMatchObject({ path: "f.txt", status: "modified", unmerged: true });
  });
});

describe("splitCombinedDiff and buildDiffFiles", () => {
  it("keeps raw records, numstat counts and sections apart so callers can drop sections", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "a\n", ".env": "K=1\n" } }]);
    write(r.dir, "a.txt", "b\n");
    write(r.dir, ".env", "K=2\n");
    git(r.dir, "add", "-A");
    const raw = splitCombinedDiff(await staged(r.dir));
    expect(raw.records.map((x) => x.path)).toEqual([".env", "a.txt"]);
    expect(raw.records.map((x) => x.sections.length)).toEqual([1, 1]);
    expect(raw.records[0]).toMatchObject({ status: "M", additions: 1, deletions: 1, oldMode: "100644" });
    const dropped = { records: raw.records.map((x) => (x.path === ".env" ? { ...x, sections: [], secret: true as const } : x)) };
    const files = buildDiffFiles(dropped);
    expect(files[0]).toMatchObject({ path: ".env", secretOmitted: true, hunks: [] });
    expect(files[1]!.hunks).toHaveLength(1);
  });
});

describe("parseCombinedDiff fails closed", () => {
  const sha = "a".repeat(40);
  const raw = (path: string, status = "M"): string => `:100644 100644 ${sha} ${sha} ${status}\0${path}\0`;
  const patch = (path: string): string =>
    `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
  const good = `${raw("a.txt")}1\t1\ta.txt\0\0${patch("a.txt")}`;

  it("accepts the hand-written good case", () => {
    expect(parseCombinedDiff(good)[0]).toMatchObject({ path: "a.txt", additions: 1, deletions: 1 });
  });

  it("rejects a patch with fewer or more sections than raw records", () => {
    const two = `${raw("a.txt")}${raw("b.txt")}1\t1\ta.txt\x001\t1\tb.txt\0\0`;
    expect(() => parseCombinedDiff(`${two}${patch("a.txt")}`)).toThrow(JudgmentParseError);
    expect(() => parseCombinedDiff(`${good}${patch("b.txt")}`)).toThrow(/2 patch sections for 1 changed files/);
    expect(() => parseCombinedDiff(`${raw("a.txt")}1\t1\ta.txt\0\0`)).toThrow(/0 patch sections/);
  });

  it("rejects a type change with only one section", () => {
    expect(() => parseCombinedDiff(`${raw("a.txt", "T")}1\t1\ta.txt\0\0${patch("a.txt")}`)).toThrow(JudgmentParseError);
  });

  it("rejects numstat records that do not match the raw records", () => {
    expect(() => parseCombinedDiff(`${raw("a.txt")}1\t1\tother.txt\0\0${patch("a.txt")}`)).toThrow(/numstat/);
    expect(() => parseCombinedDiff(`${raw("a.txt")}garbage\0\0${patch("a.txt")}`)).toThrow(/numstat/);
  });

  it("rejects a bad raw record, truncated output and a patch with no header", () => {
    expect(() => parseCombinedDiff(`:100644 100644 nothex ${sha} M\0a.txt\0`)).toThrow(JudgmentParseError);
    expect(() => parseCombinedDiff(`${raw("a.txt")}1\t1\ta.txt`)).toThrow(/ended/);
    expect(() => parseCombinedDiff(`${raw("a.txt")}1\t1\ta.txt\0\0junk before header\n${patch("a.txt")}`)).toThrow(
      /does not start with a diff header/,
    );
    expect(() => parseCombinedDiff("not a diff")).toThrow(JudgmentParseError);
  });

  it("rejects a hunk whose line counts disagree with its header", () => {
    const short = good.replace("@@ -1 +1 @@\n-a\n+b\n", "@@ -1,2 +1 @@\n-a\n+b\n");
    expect(() => parseCombinedDiff(short)).toThrow(/fewer lines/);
    const long = good.replace("@@ -1 +1 @@\n-a\n+b\n", "@@ -1 +1 @@\n-a\n+b\n+c\n");
    expect(() => parseCombinedDiff(long)).toThrow(JudgmentParseError);
  });
});

describe("parseHunks (hunk-only text)", () => {
  it("reads a GitHub patch: function context, several hunks, numbering and omitted counts", () => {
    const patch = [
      "@@ -1,4 +1,5 @@ function top() {",
      " a",
      "-b",
      "+B",
      "+B2",
      " c",
      " d",
      "@@ -20 +21 @@",
      "-old",
      "+new",
    ].join("\n");
    const hunks = parseHunks(patch);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]).toMatchObject({ baseStart: 1, baseLines: 4, newStart: 1, newLines: 5, section: "function top() {" });
    expect(hunks[0]!.lines.map((l) => [l.kind[0], l.base, l.new])).toEqual([
      ["c", 1, 1], ["d", 2, undefined], ["a", undefined, 2], ["a", undefined, 3], ["c", 3, 4], ["c", 4, 5],
    ]);
    expect(hunks[1]).toMatchObject({ baseStart: 20, baseLines: 1, newStart: 21, newLines: 1, section: "" });
    expect(hunks[1]!.lines).toEqual([
      { kind: "deleted", text: "old", base: 20 },
      { kind: "added", text: "new", new: 21 },
    ]);
  });

  it("reads an empty string as no hunks, and a trailing newline as nothing", () => {
    expect(parseHunks("")).toEqual([]);
    expect(parseHunks("@@ -0,0 +1 @@\n+x\n")).toHaveLength(1);
  });

  it("treats an empty line inside a hunk as an empty context line", () => {
    const hunks = parseHunks("@@ -1,3 +1,3 @@\n a\n\n-c\n+d");
    expect(hunks[0]!.lines.map((l) => `${l.kind[0]}:${l.text}`)).toEqual(["c:a", "c:", "d:c", "a:d"]);
  });

  it("attaches no-newline markers to the line before them", () => {
    const h = parseHunks("@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file")[0]!;
    expect(h.lines).toHaveLength(3);
    expect(h.noNewlineAtEnd).toEqual({ base: true, new: true });
    const ctx = parseHunks("@@ -1 +1 @@\n a\n\\ No newline at end of file")[0]!;
    expect(ctx.noNewlineAtEnd).toEqual({ base: true, new: true });
  });

  it("strips CR and keeps U+2028 in function context", () => {
    const h = parseHunks("@@ -1 +1 @@ fn\u2028ctx\r\n-a\r\n+b\r")[0]!;
    expect(h.section).toBe("fn\u2028ctx");
    expect(h.lines.map((l) => l.text)).toEqual(["a", "b"]);
  });

  it("rejects count mismatches in both directions, a missing header and bad line markers", () => {
    expect(() => parseHunks("@@ -1,3 +1,3 @@\n a\n-b")).toThrow(/fewer lines/);
    expect(() => parseHunks("@@ -1 +1 @@\n-a\n+b\n c")).toThrow(JudgmentParseError);
    expect(() => parseHunks(" a\n-b")).toThrow(/expected a hunk header/);
    expect(() => parseHunks("@@ -1 +1 @@\n*a\n+b")).toThrow(/unexpected character/);
    expect(() => parseHunks("@@ -1 +1 @@\n-a\n-b")).toThrow(JudgmentParseError);
    expect(() => parseHunks("\\ No newline at end of file")).toThrow(JudgmentParseError);
  });

  it("is the same code as the git path: a real section's hunk part gives the same lines", async () => {
    const r = repo([{ message: "init", files: { "a.txt": "1\n2\n3\n4\n5\n" } }]);
    write(r.dir, "a.txt", "1\n2\nX\n4\n5\n");
    git(r.dir, "add", "-A");
    const out = await staged(r.dir);
    const fromGit = parseCombinedDiff(out)[0]!.hunks;
    const patchText = out.slice(out.indexOf("@@ "));
    expect(parseHunks(patchText)).toEqual(fromGit);
  });
});
