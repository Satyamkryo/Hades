import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { judgmentsDir } from "../src/home/layout.js";
import { findBriefById, readBrief, saveBrief } from "../src/review/brief-store.js";
import { computeLayout } from "../src/review/layout.js";
import { briefFile, makeBrief } from "./helpers/judgment-brief.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("brief store: core", () => {
  it("saves a brief atomically under the Repo's judgments folder and reads it back, by Repo and by id", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "1\n" } }]);
    repos.push(repo);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const brief = makeBrief(repo.dir, [
      briefFile({ path: "src/a.ts", score: 2, headerKib: 1, hunks: [3] }),
      briefFile({ path: "package-lock.json", extra: { lockfile: true, hunks: [] } }),
    ]);
    brief.layout = computeLayout(brief);

    const warnings = await saveBrief(hadesHome, brief);
    expect(warnings).toEqual([]);

    // One file, named by the id, no temporary file left, and not inside the Repo.
    const dir = judgmentsDir(hadesHome, repo.dir);
    expect(readdirSync(dir)).toEqual([`${brief.judgmentId}.json`]);
    expect(path.relative(repo.dir, dir).startsWith("..")).toBe(true);

    const read = await readBrief(hadesHome, repo.dir, brief.judgmentId);
    expect(read).toEqual({ status: "found", brief });
    // `submit_omens` finds it without knowing the Repo.
    expect(await findBriefById(hadesHome, brief.judgmentId)).toEqual({ status: "found", brief });
  });
});
