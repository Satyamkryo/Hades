import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveOptions } from "../src/config.js";
import { reportsDir } from "../src/home/layout.js";
import { saveReport } from "../src/report/store.js";
import type { UnderworldReport } from "../src/report/types.js";
import { git, makeRepo } from "./helpers/repo.js";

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

const sha = "b".repeat(40);

function fakeReport(repoDir: string, over: Partial<UnderworldReport> = {}): UnderworldReport {
  return {
    status: "ok",
    repo: repoDir,
    baseSha: sha,
    confirmation: "rules",
    options: resolveOptions(),
    deps: { method: "none", workspace: false },
    warnings: [],
    entries: [],
    unguarded: [],
    rejected: [],
    llmErrors: [],
    totals: {
      commitsScanned: 1, candidates: 1, rejectedByLlm: 0, llmErrors: 0, unchecked: 0,
      staleCleaned: 0, processed: 0, escaped: 0, buried: 0, lost: 0, unguarded: 0,
    },
    droppedUnverified: [],
    ...over,
  };
}

describe("report store", () => {
  it("saves a report outside the repo with a complete file and no temp leftovers", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    const home = tempDir("hades-home-");
    try {
      const report = fakeReport(repo.dir);
      const file = await saveReport(report, { hadesHome: home });
      expect(path.dirname(file)).toBe(reportsDir(home, repo.dir));
      expect(path.basename(file)).toMatch(/\.json$/);
      expect(path.basename(file)).toContain("bbbbbbb");
      const parsed = JSON.parse(readFileSync(file, "utf8")) as UnderworldReport;
      expect(parsed).toEqual(report);
      const leftovers = readdirSync(path.dirname(file)).filter((n) => n.includes(".tmp-"));
      expect(leftovers).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  it("refuses to save a report inside the repo", async () => {
    const root = tempDir("hades-home-");
    const repoDir = path.join(root, "proj");
    const home = path.join(repoDir, "subhome");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-q");
    await expect(saveReport(fakeReport(repoDir), { hadesHome: home })).rejects.toThrow(/Refusing/);
  });
});
