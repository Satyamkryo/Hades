import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveOptions } from "../src/config.js";
import { saveReport } from "../src/report/store.js";
import type { UnderworldReport } from "../src/report/types.js";
import { validateRepo } from "../src/repo/validate.js";
import { readContext } from "../src/review/context.js";
import { readTarget } from "../src/review/targets.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function fakeReport(repo: string, baseSha: string, escapedSha: string, file: string): UnderworldReport {
  return {
    status: "ok", repo, baseSha, confirmation: "rules", options: resolveOptions(),
    deps: { method: "none", workspace: false }, warnings: [],
    entries: [{ sha: escapedSha, label: "escaped", filesReverted: [file] }] as unknown as UnderworldReport["entries"],
    unguarded: [], rejected: [], llmErrors: [],
    totals: {
      commitsScanned: 1, candidates: 1, rejectedByLlm: 0, llmErrors: 0, unchecked: 0,
      staleCleaned: 0, processed: 1, escaped: 1, buried: 0, lost: 0, unguarded: 0,
    },
    droppedUnverified: [],
  };
}

describe("readContext: core", () => {
  it("scores, orders and annotates changed files with an Escaped soul and a related test", async () => {
    const r = makeRepo([
      { message: "add calc", files: { "src/calc.js": "a\nb\nc\n", "src/other.js": "x\ny\n", "test/calc.test.js": "t\n" } },
      { message: "fix: crash in calc", files: { "src/calc.js": "a\nb fixed\nc\n" } },
      { message: "fix: another crash in calc", files: { "src/calc.js": "a\nb fixed\nc fixed\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    await saveReport(fakeReport(r.dir, r.shas[2]!, r.shas[1]!, "src/calc.js"), { hadesHome });
    writeFileSync(path.join(r.dir, "src/other.js"), "x\ny\nz\nw\n"); // two added lines, more than calc.js
    writeFileSync(path.join(r.dir, "src/calc.js"), "a\nb fixed\nc fixed\nd\n");
    const repo = await validateRepo(r.dir);
    const read = await readTarget(repo, { kind: "uncommitted" });

    const context = await readContext(r.dir, read.files, { treeFiles: read.treeFiles, hadesHome });

    // calc.js has fix history, so it comes first even though other.js changed more lines.
    expect(context.ordered.map((f) => f.path)).toEqual(["src/calc.js", "src/other.js"]);
    const calc = context.byPath.get("src/calc.js")!;
    expect(calc.score).toBeGreaterThan(0);
    expect(calc.fixes).toBe(2);
    expect(calc.escapedSouls).toEqual([
      { sha: r.shas[1], subject: "fix: crash in calc", report: expect.stringMatching(/\.json$/) },
    ]);
    expect(calc.relatedTests).toEqual(["test/calc.test.js"]);
    const other = context.byPath.get("src/other.js")!;
    expect(other.fixes).toBe(0);
    expect(other.score).toBeLessThan(calc.score);
    expect(other.escapedSouls).toEqual([]);
    expect(context.report).toBe(calc.escapedSouls[0]!.report);
    expect(context.warnings).toEqual([]);
    // the Repo is untouched
    expect(git(r.dir, "status", "--porcelain").trim().split("\n")).toHaveLength(2);
  });
});
