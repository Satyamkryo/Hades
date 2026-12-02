import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HadesConfigError } from "../src/errors.js";
import {
  MAX_DIFF_BYTES,
  MAX_DIFF_FILES,
  classifyFiles,
  markSecretRecords,
} from "../src/review/classify.js";
import {
  buildDiffFiles,
  splitCombinedDiff,
  type DiffFile,
  type RawDiff,
  type RawRecord,
} from "../src/review/diff-parse.js";
import { reviewGit } from "../src/review/git-read.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const MARKER = "UNIQUE-SECRET-MARKER-77c1";
const SHA = "a".repeat(40);

const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

function record(p: string, extra: Partial<RawRecord> = {}): RawRecord {
  return {
    oldMode: "100644", newMode: "100644", oldSha: SHA, newSha: SHA, status: "M", path: p,
    additions: 1, deletions: 1, binaryCounts: false,
    sections: [`diff --git a/${p} b/${p}\nindex 1..2 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-old ${MARKER}\n+new ${MARKER}\n`],
    ...extra,
  };
}

function file(p: string, lines = 1, extra: Partial<DiffFile> = {}): DiffFile {
  return {
    path: p, status: "modified", additions: lines, deletions: 0,
    hunks: [{
      baseStart: 1, baseLines: 0, newStart: 1, newLines: lines, section: "",
      lines: Array.from({ length: lines }, (_, i) => ({ kind: "added" as const, text: `line ${i}`, new: i + 1 })),
    }],
    ...extra,
  };
}

const paths = (files: readonly DiffFile[]): string[] => files.map((f) => f.path);

describe("markSecretRecords", () => {
  it("drops the sections of Secret files by path and marks them", () => {
    const raw: RawDiff = {
      records: [".env", "config/.env.local", "certs/a.pem", "id_rsa", "keys/x.key", "store.p12", "credentials.json", "src/app.ts"].map((p) => record(p)),
    };
    const out = markSecretRecords(raw);
    expect(out.records.map((r) => r.secret === true)).toEqual([true, true, true, true, true, true, true, false]);
    for (const r of out.records.slice(0, -1)) expect(r.sections).toEqual([]);
    expect(out.records.at(-1)!.sections).toHaveLength(1);
    expect(JSON.stringify(out.records.slice(0, -1))).not.toContain(MARKER);
  });

  it("treats a file renamed from a Secret file as a Secret file", () => {
    const out = markSecretRecords({
      records: [record("config/settings.txt", { status: "R", previousPath: ".env.production" })],
    });
    expect(out.records[0]).toMatchObject({ secret: true, sections: [] });
    expect(out.records[0]!.path).toBe("config/settings.txt");
  });

  it("second check: a section header naming a Secret file marks the record, whatever its path says", () => {
    const sneaky = record("notes/readme.txt", {
      sections: [`diff --git a/.env b/notes/readme.txt\nrename from .env\nrename to notes/readme.txt\n@@ -1 +1 @@\n-${MARKER}\n+x\n`],
    });
    const out = markSecretRecords({ records: [sneaky, record("plain.txt")] });
    expect(out.records[0]).toMatchObject({ secret: true, sections: [] });
    expect(out.records[1]!.secret).toBeUndefined();
  });

  it("is pure and keeps counts, status and paths", () => {
    const raw: RawDiff = { records: [record(".env", { additions: 4, deletions: 2 })] };
    const before = JSON.stringify(raw);
    const out = markSecretRecords(raw);
    expect(JSON.stringify(raw)).toBe(before);
    expect(out.records[0]).toMatchObject({ path: ".env", status: "M", additions: 4, deletions: 2 });
  });

  it("makes buildDiffFiles list the file with secretOmitted and no content (real git output)", async () => {
    const r = makeRepo([{ message: "init", files: { ".env": `K=1 ${MARKER}\n`, "keep.txt": "k\n" } }]);
    repos.push(r);
    mkdirSync(path.join(r.dir, "deploy"), { recursive: true });
    writeFileSync(path.join(r.dir, ".env"), `K=2 ${MARKER}\n`);
    writeFileSync(path.join(r.dir, "deploy", "server.pem"), `PEM ${MARKER}\n`);
    writeFileSync(path.join(r.dir, "keep.txt"), "k2\n");
    git(r.dir, "add", "-A");
    const out = (
      await reviewGit(r.dir, [
        "diff", "--cached", "--raw", "--numstat", "-p", "-z", "-M", "-C", "--no-abbrev", "--no-color",
        "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--",
      ])
    ).stdout;
    expect(out).toContain(MARKER); // git really printed it
    const files = buildDiffFiles(markSecretRecords(splitCombinedDiff(out)));
    expect(paths(files)).toEqual([".env", "deploy/server.pem", "keep.txt"]);
    expect(files[0]).toMatchObject({ secretOmitted: true, hunks: [], status: "modified", additions: 1, deletions: 1 });
    expect(files[1]).toMatchObject({ secretOmitted: true, hunks: [], status: "added" });
    expect(files[2]!.hunks).toHaveLength(1);
    expect(JSON.stringify(files)).not.toContain(MARKER);
  });
});

describe("classifyFiles: files filter", () => {
  it("keeps only listed paths, by path or previous path, in the original order", () => {
    const files = [file("a.ts"), file("b.ts"), file("moved.ts", 1, { status: "renamed", previousPath: "old/name.ts" }), file("c.ts")];
    const out = classifyFiles(files, { only: ["c.ts", "old/name.ts", "a.ts"] });
    expect(paths(out.files)).toEqual(["a.ts", "moved.ts", "c.ts"]);
    expect(out.warnings).toEqual([]);
    expect(out.incomplete).toBe(false);
  });

  it("normalises listed paths and rejects absolute and escaping ones", () => {
    const files = [file("src/a.ts")];
    expect(paths(classifyFiles(files, { only: ["./src\\a.ts"] }).files)).toEqual(["src/a.ts"]);
    for (const bad of ["/abs/a.ts", "C:\\x\\a.ts", "../a.ts", "a/../../b", ""]) {
      expect(() => classifyFiles(files, { only: [bad] }), bad).toThrow(HadesConfigError);
    }
  });

  it("warns once about listed paths that are not in the diff, cut to 20 names", () => {
    const out = classifyFiles([file("a.ts")], { only: ["a.ts", "x.ts", "y.ts"] });
    expect(out.warnings).toEqual(["files not in the diff: x.ts, y.ts"]);
    const many = Array.from({ length: 25 }, (_, i) => `missing-${i}.ts`);
    const cut = classifyFiles([file("a.ts")], { only: ["a.ts", ...many] });
    expect(cut.warnings).toHaveLength(1);
    expect(cut.warnings[0]).toContain("missing-19.ts");
    expect(cut.warnings[0]).not.toContain("missing-20.ts");
    expect(cut.warnings[0]).toMatch(/\(and 5 more\)$/);
  });

  it("keeps a listed Secret file as its omitted entry and warns for one that is not in the diff", () => {
    const secret = file(".env", 0, { secretOmitted: true, hunks: [] });
    const out = classifyFiles([secret, file("a.ts")], { only: [".env", "other/.env"] });
    expect(out.files).toEqual([secret]);
    expect(out.warnings).toEqual(["files not in the diff: other/.env"]);
  });

  it("deduplicates repeated listed paths", () => {
    const out = classifyFiles([file("a.ts")], { only: ["a.ts", "./a.ts", "a.ts"] });
    expect(paths(out.files)).toEqual(["a.ts"]);
    expect(out.warnings).toEqual([]);
  });
});

describe("classifyFiles: Lockfiles", () => {
  const lock = (p: string): DiffFile => file(p, 40, { additions: 40, deletions: 3 });

  it("lists an unnamed Lockfile with path, status and counts only", () => {
    const names = ["package-lock.json", "web/yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json", "deep/er/bun.lockb"];
    const out = classifyFiles(names.map(lock));
    for (const f of out.files) {
      expect(f).toMatchObject({ lockfile: true, hunks: [], status: "modified", additions: 40, deletions: 3 });
    }
    expect(paths(out.files)).toEqual(names);
  });

  it("flags a binary Lockfile too, and does not flag look-alikes", () => {
    const bun = file("bun.lockb", 0, { status: "binary", hunks: [] });
    const out = classifyFiles([bun, file("my-package-lock.json"), file("package-lock.json.bak"), file("lock/yarn.lock.md")]);
    expect(out.files[0]).toMatchObject({ lockfile: true, status: "binary" });
    for (const f of out.files.slice(1)) {
      expect(f.lockfile).toBeUndefined();
      expect(f.hunks).toHaveLength(1);
    }
  });

  it("judges a Lockfile named in files like any other file", () => {
    const out = classifyFiles([lock("package-lock.json"), lock("web/yarn.lock")], { only: ["package-lock.json", "web/yarn.lock"] });
    for (const f of out.files) {
      expect(f.lockfile).toBeUndefined();
      expect(f.hunks).toHaveLength(1);
    }
  });

  it("judges a renamed Lockfile named by its previous path", () => {
    const moved = file("pnpm-lock.yaml", 5, { status: "renamed", previousPath: "old/pnpm-lock.yaml" });
    const out = classifyFiles([moved], { only: ["old/pnpm-lock.yaml"] });
    expect(out.files[0]!.hunks).toHaveLength(1);
    expect(out.files[0]!.lockfile).toBeUndefined();
  });

  it("keeps a Lockfile out of the limits", () => {
    const files = [...Array.from({ length: 5 }, (_, i) => lock(`l${i}/package-lock.json`)), file("a.ts"), file("b.ts")];
    const out = classifyFiles(files, { maxFiles: 2 });
    expect(out.files.filter((f) => f.diffOmitted).length).toBe(0);
    expect(out.incomplete).toBe(false);
  });
});

describe("classifyFiles: limits", () => {
  it("has the documented defaults", () => {
    expect(MAX_DIFF_FILES).toBe(300);
    expect(MAX_DIFF_BYTES).toBe(5 * 1024 * 1024);
  });

  it("keeps 300 files with hunks and omits the 301st and later, with one warning", () => {
    const files = Array.from({ length: 303 }, (_, i) => file(`f${String(i).padStart(3, "0")}.ts`));
    const out = classifyFiles(files);
    expect(out.files.slice(0, 300).every((f) => f.hunks.length === 1 && f.diffOmitted === undefined)).toBe(true);
    for (const f of out.files.slice(300)) expect(f).toMatchObject({ diffOmitted: true, hunks: [] });
    expect(out.files.slice(300).map((f) => f.path)).toEqual(["f300.ts", "f301.ts", "f302.ts"]);
    expect(out.warnings).toEqual([
      "3 files have no diff shown (3 past the 300-file limit); name them in files to judge them",
    ]);
    expect(out.incomplete).toBe(true);
  });

  it("accepts exactly 300 files", () => {
    const out = classifyFiles(Array.from({ length: 300 }, (_, i) => file(`f${i}.ts`)));
    expect(out.warnings).toEqual([]);
    expect(out.incomplete).toBe(false);
  });

  it("counts UTF-8 bytes of line text: exactly at the limit fits, one byte more does not", () => {
    const withText = (p: string, text: string): DiffFile => ({
      ...file(p, 1),
      hunks: [{ baseStart: 1, baseLines: 0, newStart: 1, newLines: 1, section: "", lines: [{ kind: "added", text, new: 1 }] }],
    });
    const exact = classifyFiles([withText("a.ts", "é".repeat(5)), withText("b.ts", "x".repeat(10))], { maxBytes: 20 }); // 10 + 10 bytes
    expect(exact.incomplete).toBe(false);
    const over = classifyFiles([withText("a.ts", "é".repeat(5)), withText("b.ts", "x".repeat(11))], { maxBytes: 20 });
    expect(over.files[1]).toMatchObject({ diffOmitted: true, hunks: [] });
    expect(over.incomplete).toBe(true);
    expect(over.warnings[0]).toContain("20 bytes");
  });

  it("byte limit: a huge file early is omitted alone, later small files keep their hunks", () => {
    const files = [file("a.ts"), file("big.ts", 1000), file("small.ts"), file("tiny.ts")]; // big is about 8 KB
    const out = classifyFiles(files, { maxBytes: 100 });
    const byPath = new Map(out.files.map((f) => [f.path, f]));
    expect(byPath.get("a.ts")!.hunks).toHaveLength(1);
    expect(byPath.get("big.ts")).toMatchObject({ diffOmitted: true, hunks: [] });
    expect(byPath.get("small.ts")!.hunks).toHaveLength(1);
    expect(byPath.get("tiny.ts")!.hunks).toHaveLength(1);
    expect(out.files.filter((f) => f.diffOmitted).map((f) => f.path)).toEqual(["big.ts"]);
    expect(out.warnings).toEqual([
      "1 file has no diff shown (1 larger than the 100 bytes limit of diff text); reduce the diff for that file to judge it",
    ]);
    expect(out.incomplete).toBe(true);
  });

  it("byte limit: a file that fits after the budget is nearly spent still keeps its hunks", () => {
    const out = classifyFiles([file("a.ts", 5), file("b.ts", 5), file("c.ts", 1)], { maxBytes: 50 }); // "line N" = 6 bytes
    expect(out.files.map((f) => f.diffOmitted === true)).toEqual([false, true, false]);
  });

  it("file limit stays a hard stop: later files are omitted even when they would fit the bytes", () => {
    const out = classifyFiles([file("a.ts"), file("b.ts"), file("c.ts"), file("d.ts")], { maxFiles: 2 });
    expect(out.files.map((f) => f.diffOmitted === true)).toEqual([false, false, true, true]);
    expect(out.warnings).toEqual(["2 files have no diff shown (2 past the 2-file limit); name them in files to judge them"]);
  });

  it("gives one warning with both reasons when both limits omit files, and skips files without hunks", () => {
    const files = [
      file("a.ts"), file("big.ts", 1000), file(".env", 0, { secretOmitted: true, hunks: [] }),
      file("img.png", 0, { status: "binary", hunks: [] }), file("package-lock.json", 50), file("b.ts"), file("c.ts"),
    ];
    const out = classifyFiles(files, { maxBytes: 100, maxFiles: 2 });
    const byPath = new Map(out.files.map((f) => [f.path, f]));
    expect(byPath.get("big.ts")!.diffOmitted).toBe(true);
    expect(byPath.get("b.ts")!.hunks).toHaveLength(1);
    expect(byPath.get("c.ts")!.diffOmitted).toBe(true);
    for (const p of [".env", "img.png", "package-lock.json"]) expect(byPath.get(p)!.diffOmitted).toBeUndefined();
    expect(byPath.get("package-lock.json")).toMatchObject({ lockfile: true });
    expect(out.warnings).toEqual([
      "2 files have no diff shown (1 larger than the 100 bytes limit of diff text; 1 past the 2-file limit); name them in files to judge them, but reduce the diff for files larger than the limit",
    ]);
  });
  it("does not count Secret, binary or no-hunk files, and keeps omitted files in the list with their counts", () => {
    const out = classifyFiles([file("a.ts", 3, { additions: 3 }), file("b.ts", 3)], { maxFiles: 1 });
    expect(out.files[1]).toMatchObject({ path: "b.ts", additions: 3, status: "modified", diffOmitted: true, hunks: [] });
  });

  it("applies the filter first, so listed files are counted and unlisted ones are not", () => {
    const files = Array.from({ length: 5 }, (_, i) => file(`f${i}.ts`));
    const out = classifyFiles(files, { only: ["f3.ts", "f4.ts"], maxFiles: 2 });
    expect(out.incomplete).toBe(false);
    expect(paths(out.files)).toEqual(["f3.ts", "f4.ts"]);
  });

  it("does not change its input", () => {
    const files = [file("a.ts"), file("package-lock.json", 3), file("b.ts")];
    const before = JSON.stringify(files);
    classifyFiles(files, { maxFiles: 1 });
    expect(JSON.stringify(files)).toBe(before);
  });
});
