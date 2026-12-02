import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HadesConfigError } from "../src/errors.js";
import { assertOutsideRepo, canonicalForComparison, isInside } from "../src/home/inside.js";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hades-test-inside-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

describe("isInside", () => {
  const root = path.parse(tmpdir()).root;
  const parent = path.join(root, "a", "repo");

  it("is true for the folder itself and for anything below it", () => {
    expect(isInside(parent, parent)).toBe(true);
    expect(isInside(parent, path.join(parent, "x"))).toBe(true);
    expect(isInside(parent, path.join(parent, "x", "y", "z.txt"))).toBe(true);
  });

  it("is false for siblings, parents and look-alike names", () => {
    expect(isInside(parent, path.join(root, "a"))).toBe(false);
    expect(isInside(parent, path.join(root, "a", "repo2"))).toBe(false);
    expect(isInside(parent, path.join(root, "a", "other", "x"))).toBe(false);
    expect(isInside(parent, path.join(parent, "..", "repo2"))).toBe(false);
  });

  it("is false for a file on another drive (Windows) or a different root", () => {
    if (process.platform === "win32") {
      expect(isInside("C:\\repo", "D:\\repo\\x")).toBe(false);
    } else {
      expect(isInside("/repo", "/other/repo/x")).toBe(false);
    }
  });
});

describe("canonicalForComparison", () => {
  it("keeps the part that does not exist and resolves the part that does", () => {
    const dir = makeDir();
    const missing = path.join(dir, "no", "such", "file.txt");
    const canonical = canonicalForComparison(missing);
    expect(canonical.toLowerCase().endsWith(path.join("no", "such", "file.txt").toLowerCase())).toBe(true);
    expect(isInside(canonicalForComparison(dir), canonical)).toBe(true);
  });

  it.runIf(process.platform === "win32")("folds case on Windows", () => {
    const dir = makeDir();
    expect(canonicalForComparison(dir.toUpperCase())).toBe(canonicalForComparison(dir.toLowerCase()));
  });
});

describe("assertOutsideRepo", () => {
  it("throws a HadesConfigError for a file inside the Repo, including a missing one", () => {
    const repo = makeDir();
    expect(() => assertOutsideRepo(repo, path.join(repo, "judgments", "j.json"))).toThrow(
      HadesConfigError,
    );
    expect(() => assertOutsideRepo(repo, repo)).toThrow(/inside the Repo/);
  });

  it("accepts a file outside the Repo, even a look-alike sibling", () => {
    const parent = makeDir();
    const repo = path.join(parent, "repo");
    mkdirSync(repo);
    mkdirSync(path.join(parent, "repo2"));
    expect(() => assertOutsideRepo(repo, path.join(parent, "repo2", "j.json"))).not.toThrow();
    expect(() => assertOutsideRepo(repo, path.join(parent, "home", "j.json"))).not.toThrow();
  });

  it("sees through a link that points into the Repo", () => {
    const parent = makeDir();
    const repo = path.join(parent, "repo");
    mkdirSync(repo);
    const link = path.join(parent, "link");
    try {
      symlinkSync(repo, link, "junction");
    } catch {
      return; // links cannot be made here (no privilege): nothing to check
    }
    expect(() => assertOutsideRepo(repo, path.join(link, "j.json"))).toThrow(HadesConfigError);
  });

  it.runIf(process.platform === "win32")("folds case on Windows", () => {
    const repo = makeDir();
    expect(() => assertOutsideRepo(repo.toUpperCase(), path.join(repo.toLowerCase(), "x"))).toThrow(
      HadesConfigError,
    );
  });
});
