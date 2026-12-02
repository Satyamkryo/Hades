import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoId } from "../src/cache/repo-id.js";
import {
  cachePath,
  defaultHadesHome,
  historyDir,
  judgmentsDir,
  legacyReportsDir,
  repoFolder,
  reportsDir,
  verdictsDir,
} from "../src/home/layout.js";

const tempDirs: string[] = [];

function makeRepoRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hades-layout-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

describe("home layout", () => {
  const home = path.join(path.parse(tmpdir()).root, "some-hades-home");

  it("puts everything for a repo in <home>/<repo-id>", () => {
    const root = makeRepoRoot();
    const folder = path.join(home, repoId(root));
    expect(repoFolder(home, root)).toBe(folder);
    expect(cachePath(home, root)).toBe(path.join(folder, "cache.db"));
    expect(reportsDir(home, root)).toBe(path.join(folder, "reports"));
    expect(historyDir(home, root)).toBe(path.join(folder, "history"));
    expect(judgmentsDir(home, root)).toBe(path.join(folder, "judgments"));
    expect(verdictsDir(home, root)).toBe(path.join(folder, "verdicts"));
  });

  it("keeps the legacy reports folder directly under the home", () => {
    expect(legacyReportsDir(home)).toBe(path.join(home, "reports"));
  });

  it("defaults the home to ~/.hades", () => {
    expect(defaultHadesHome()).toBe(path.join(homedir(), ".hades"));
  });

  it("gives different repos different folders", () => {
    expect(repoFolder(home, makeRepoRoot())).not.toBe(repoFolder(home, makeRepoRoot()));
  });

  it.runIf(process.platform === "win32")("folds Windows path case into one repo folder", () => {
    const root = makeRepoRoot();
    expect(repoFolder(home, root.toUpperCase())).toBe(repoFolder(home, root.toLowerCase()));
    expect(cachePath(home, root.toUpperCase())).toBe(cachePath(home, root));
  });
});
