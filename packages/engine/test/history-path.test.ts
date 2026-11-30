import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { historyDir } from "../src/home/layout.js";
import { historyPath, isInsideRepo } from "../scripts/history-path.js";

const when = new Date("2024-01-02T03:04:05.678Z");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("historyPath containment", () => {
  it("writes to the Repo folder's history directory, outside the repo", () => {
    const home = tempDir("hades-home-");
    const repo = path.join(tempDir("hades-work-"), "proj");
    mkdirSync(repo);
    const p = historyPath(repo, "abcdef123", when, home);
    expect(p).toBe(
      path.join(historyDir(home, repo), "proj-abcdef1-2024-01-02T03-04-05-678Z.json"),
    );
    // The old shared history folder is left alone.
    expect(p.startsWith(path.join(home, "history"))).toBe(false);
  });

  it("allows a repo nested under home (outside destination)", () => {
    const home = tempDir("hades-home-");
    const repo = path.join(home, "repo");
    mkdirSync(repo);
    expect(() => historyPath(repo, "abcdef123", when, home)).not.toThrow();
  });

  it("refuses a destination inside the repo (home equals repo)", () => {
    const home = tempDir("hades-home-");
    expect(() => historyPath(home, "abcdef123", when, home)).toThrow(/Refusing/);
  });

  it("refuses a destination inside the repo (home nested in repo)", () => {
    const repo = tempDir("hades-work-");
    const home = path.join(repo, "sub");
    expect(() => historyPath(repo, "abcdef123", when, home)).toThrow(/Refusing/);
  });
  it("rejects empty paths and relative descendants, allows outside and absolute", () => {
    const repo = path.resolve("/a/repo");
    // Empty relative path (same directory).
    expect(isInsideRepo(repo, repo)).toBe(true);
    // Relative descendant inside the repo.
    expect(isInsideRepo(repo, path.join(repo, "sub", "file.json"))).toBe(true);
    // Outside destination (parent / sibling).
    expect(isInsideRepo(repo, path.resolve("/a/other"))).toBe(false);
    expect(isInsideRepo(repo, path.dirname(repo))).toBe(false);
    // Absolute relative-path result (different Windows drives) is outside.
    const absRel = path.win32.relative("C:\\repo", "D:\\out\\file.json");
    expect(path.win32.isAbsolute(absRel)).toBe(true);
    if (process.platform === "win32") {
      expect(isInsideRepo("C:\\repo", "D:\\out\\file.json")).toBe(false);
    }
  });
});
