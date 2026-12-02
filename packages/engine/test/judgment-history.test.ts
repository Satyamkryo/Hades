import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SharedHostBudget } from "../src/ask/ask-history.js";
import type { DiffFile } from "../src/review/diff-parse.js";
import { validateRepo } from "../src/repo/validate.js";
import { readHistory } from "../src/review/history.js";
import { readTarget } from "../src/review/targets.js";
import { createFakeHost } from "./helpers/fake-host.js";
import { createFakeLlm } from "./helpers/fake-llm.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("readHistory: core", () => {
  it("reads one file's history as of the Base side, with brief Sources, from a fake host", async () => {
    const r = makeRepo([
      { message: "add calc", files: { "calc.js": "a\nb\nc\n" } },
      { message: "retry the charge", files: { "calc.js": "a\nb retried\nc\n" } },
    ]);
    repos.push(r);
    git(r.dir, "remote", "add", "origin", "https://github.com/octo/lib.git");
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const prBody = "Retry the charge because the payment API times out.";
    const fake = createFakeHost({
      pulls: { [r.shas[1]!]: [{ kind: "pr", number: 12, url: "https://github.com/octo/lib/pull/12", merged: true, body: prBody }] },
      comments: {},
      issues: {},
    });
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const repo = await validateRepo(r.dir);
    const read = await readTarget(repo, { kind: "uncommitted" });
    // The LLM quotes the pull request body, as `ask_history` lets it; the engine verifies the quote.
    const llm = createFakeLlm([JSON.stringify({ quote: prBody, source: "pr" })]);
    const budget: SharedHostBudget = { limit: 30, used: 0, rateLimited: false };

    const history = await readHistory(r.dir, read.files, {
      at: read.historyAt,
      hostBudget: budget,
      deps: { host: fake.host, llm, llmModel: "test-model", hadesHome, env: {} },
    });

    const file = history.byPath.get("calc.js")!;
    expect(file.at).toBe(r.shas[1]);
    // Same-second commits tie on time, so the order between them is by SHA: compare as sets.
    expect(file.commits.map((c) => c.subject).sort()).toEqual(["add calc", "retry the charge"]);
    expect(file.echoes.map((e) => e.sha).sort()).toEqual([r.shas[0], r.shas[1]].sort());
    expect(file.warnings).toEqual([]);
    expect(history.sources.get(`commit:${r.shas[1]}`)).toMatchObject({ kind: "commit-message", text: "retry the charge" });
    expect(history.sources.get("pr:12")).toMatchObject({ kind: "pr-body" });
    expect(file.echoes.find((e) => e.sha === r.shas[1])).toMatchObject({ confidence: "said", sourceId: "pr:12", prNumber: 12 });
    expect(history.omitted.size).toBe(0);
    expect(history.warnings).toEqual([]);
    expect(budget.used).toBeGreaterThan(0);
    expect(fake.calls.pulls).toContain(r.shas[1]);
  });
});

/** Three files, each with a base commit and a change, and a working-tree edit of all three. */
async function threeFileRepo(): Promise<{ r: TestRepo; hadesHome: string; files: DiffFile[]; at: string | undefined }> {
  const r = makeRepo([
    { message: "add", files: { "a.js": "1\n2\n", "b.js": "1\n2\n", "c.js": "1\n2\n" } },
    { message: "change", files: { "a.js": "1\n2b\n", "b.js": "1\n2b\n", "c.js": "1\n2b\n" } },
  ]);
  repos.push(r);
  git(r.dir, "remote", "add", "origin", "https://github.com/octo/lib.git");
  const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
  homes.push(hadesHome);
  for (const f of ["a.js", "b.js", "c.js"]) writeFileSync(path.join(r.dir, f), "1\n2c\n");
  const read = await readTarget(await validateRepo(r.dir), { kind: "uncommitted" });
  return { r, hadesHome, files: read.files, at: read.historyAt };
}

describe("readHistory: budget and rate limit warning", () => {
  it("shared budget runs out after the first file: the later files are counted in ONE warning", async () => {
    const { r, hadesHome, files, at } = await threeFileRepo();
    const budget: SharedHostBudget = { limit: 1, used: 0, rateLimited: false };
    const fake = createFakeHost();

    const history = await readHistory(r.dir, files, {
      at, hostBudget: budget, deps: { host: fake.host, llm: null, hadesHome, env: {} },
    });

    expect(history.warnings).toEqual([
      "GitHub request budget spent: 2 files have no GitHub context (commit messages only)",
    ]);
    // The two counted files carry no per-file budget warning and are not shown as "host reads off".
    expect(history.byPath.get("b.js")!.warnings).toEqual([]);
    expect(history.byPath.get("c.js")!.warnings).toEqual([]);
    expect(history.byPath.size).toBe(3);
    expect(budget).toMatchObject({ used: 1, rateLimited: false });
  });

  it("rate limited after the first file: ONE warning with the reset time from the budget", async () => {
    const { r, hadesHome, files, at } = await threeFileRepo();
    const budget: SharedHostBudget = { limit: 30, used: 0, rateLimited: false };
    const fake = createFakeHost({ pulls: {}, comments: {}, issues: {} }, { pulls: { [at!]: "rate-limited" } });

    const history = await readHistory(r.dir, files, {
      at, hostBudget: budget, deps: { host: fake.host, llm: null, hadesHome, env: {} },
    });

    expect(budget.rateLimited).toBe(true);
    expect(budget.resetAt).toBeDefined();
    expect(history.warnings).toEqual([
      `GitHub request rate limited until ${budget.resetAt}: 2 files have no GitHub context (commit messages only)`,
    ]);
    expect(history.byPath.get("b.js")!.warnings).toEqual([]);
  });

  it("a Repo read with host: null is not counted, and nothing is spent", async () => {
    const { r, hadesHome, files, at } = await threeFileRepo();
    const budget: SharedHostBudget = { limit: 1, used: 0, rateLimited: false };

    const history = await readHistory(r.dir, files, {
      at, hostBudget: budget, deps: { host: null, llm: null, hadesHome, env: {} },
    });

    expect(history.warnings).toEqual([]);
    expect(budget).toEqual({ limit: 1, used: 0, rateLimited: false });
    expect(history.byPath.size).toBe(3);
  });
});