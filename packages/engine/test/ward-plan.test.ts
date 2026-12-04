import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitCallCount } from "../src/git/exec.js";
import { isScannerConfigFile } from "../src/ward/config-files.js";
import {
  buildCommitPlan,
  buildStagedPlan,
  buildUncommittedPlan,
  buildWholeRepoPlan,
} from "../src/ward/plan.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

describe("isScannerConfigFile", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("flags scanner configs at any depth and keeps source files", () => {
    expect(isScannerConfigFile(".gitleaks.toml")).toBe(true);
    expect(isScannerConfigFile("sub/osv-scanner.toml")).toBe(true);
    expect(isScannerConfigFile(".semgrep/rules.yml")).toBe(true);
    expect(isScannerConfigFile("src/app.js")).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});

describe("scan plan per content source", () => {
  const repos: TestRepo[] = [];

  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup();
    vi.restoreAllMocks();
  });

  function repo(): TestRepo {
    const r = makeRepo([
      { message: "init", files: { "src/app.js": "const a = 1;\n", "src/util.js": "const u = 2;\n" } },
      { message: "second", files: { "src/app.js": "const a = 3;\n" } },
    ]);
    repos.push(r);
    return r;
  }

  it("whole repo at HEAD plans every tracked file in two git calls", async () => {
    const r = repo();
    const before = gitCallCount();
    const plan = await buildWholeRepoPlan(r.dir, r.shas[1]);
    expect(gitCallCount() - before).toBe(2);
    expect(plan.entries.map((e) => e.path).sort()).toEqual(
      [".gitignore", "src/app.js", "src/util.js"].sort(),
    );
    expect(plan.entries.find((e) => e.path === "src/app.js")!.content!.toString("utf8")).toBe(
      "const a = 3;\n",
    );
    expect(plan.incomplete).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("a commit Target plans the New-side tree in two git calls", async () => {
    const r = repo();
    const before = gitCallCount();
    const plan = await buildCommitPlan(
      r.dir,
      r.shas[1]!,
      [
        { path: "src/app.js", status: "modified" },
        { path: "src/util.js", status: "modified" },
      ],
      undefined,
    );
    expect(gitCallCount() - before).toBe(2);
    expect(plan.entries.map((e) => e.path).sort()).toEqual(["src/app.js", "src/util.js"]);
    expect(plan.entries.find((e) => e.path === "src/app.js")!.content!.toString("utf8")).toBe(
      "const a = 3;\n",
    );
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("staged plans the index in three git calls", async () => {
    const r = repo();
    writeFileSync(`${r.dir}/src/app.js`, "const a = 9;\n");
    git(r.dir, "add", "src/app.js");
    const before = gitCallCount();
    const plan = await buildStagedPlan(
      r.dir,
      [{ path: "src/app.js", status: "modified" }],
      undefined,
    );
    expect(gitCallCount() - before).toBe(3);
    expect(plan.entries.map((e) => e.path)).toEqual(["src/app.js"]);
    expect(plan.entries[0]!.content!.toString("utf8")).toBe("const a = 9;\n");
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("uncommitted plans the working tree with no git calls, including an untracked file", async () => {
    const r = repo();
    writeFileSync(`${r.dir}/src/app.js`, "const a = 7;\n");
    writeFileSync(`${r.dir}/src/new.js`, "const n = 0;\n");
    const before = gitCallCount();
    const plan = await buildUncommittedPlan(
      r.dir,
      [
        { path: "src/app.js", status: "modified" },
        { path: "src/new.js", status: "added" },
      ],
      undefined,
    );
    expect(gitCallCount() - before).toBe(0);
    expect(plan.entries.map((e) => e.path).sort()).toEqual(["src/app.js", "src/new.js"]);
    expect(plan.entries.find((e) => e.path === "src/app.js")!.content!.toString("utf8")).toBe(
      "const a = 7;\n",
    );
    expect(plan.entries.find((e) => e.path === "src/new.js")!.content!.toString("utf8")).toBe(
      "const n = 0;\n",
    );
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
