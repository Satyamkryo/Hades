import { afterEach, describe, expect, it } from "vitest";
import { HadesConfigError } from "../src/errors.js";
import { gitCallCount } from "../src/git/exec.js";
import { LlmNetworkError } from "../src/llm/client.js";
import type { LlmClient } from "../src/llm/types.js";
import { resurrect } from "../src/resurrect.js";
import { answer, createFakeLlm, type FakeLlm } from "./helpers/fake-llm.js";
import { git, makeRepo, type CommitSpec, type TestRepo } from "./helpers/repo.js";
import { snapshot } from "./helpers/snapshot.js";

const repos: TestRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

function repo(commits: CommitSpec[]): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  return r;
}

// check.mjs fails while src/a.js still contains the bug marker. src/b.js is not checked,
// so reverting the fix of b.js is an escaped soul.
const check = `import fs from "node:fs";
if (fs.readFileSync("src/a.js", "utf8").includes("BUG")) { console.log("bug present"); process.exit(1); }
`;

const opts = { testCommand: "node check.mjs", timeoutMs: 30_000, installTimeoutMs: 20_000 };

/** Small generated repos run in diff-review mode, so the fake LLM confirms by message. */
const byMessage = (): FakeLlm =>
  createFakeLlm((user) => (user.includes("fix: ") ? answer(true, "it fixes a bug") : answer(false, "not a fix")));

function history(a: string, extra: Record<string, string> = {}): CommitSpec[] {
  return [
    { message: "init", files: { "check.mjs": check, "src/a.js": `const a = 'BUG';\n${a}`, "src/b.js": "const b = 'BUGB';\n", ...extra } },
    { message: "fix: a", files: { "src/a.js": `const a = 'ok';\n${a}` } },
    { message: "fix: b", files: { "src/b.js": "const b = 'ok';\n" } },
    { message: "feat: unrelated", files: { "src/c.js": "const c = 1;\n" } },
  ];
}

const noTestHistory = (): CommitSpec[] =>
  history("", { "package.json": '{"name":"x","scripts":{}}\n' });

function worktreeCount(dir: string): number {
  return git(dir, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree ")).length;
}

describe("resurrect end to end", () => {
  it("does not create candidate worktrees after cancellation during confirmation", async () => {
    const r = repo(history(""));
    const controller = new AbortController();
    const inner = byMessage();
    const llm: FakeLlm = {
      calls: inner.calls,
      async complete(system, user) {
        controller.abort();
        return inner.complete(system, user);
      },
    };
    await expect(resurrect(r.dir, opts, { llm, signal: controller.signal })).rejects.toMatchObject({ name: "HadesAbortError" });
    expect(worktreeCount(r.dir)).toBe(1);
  });
  it("labels escaped and buried, rejects non-fixes, and leaves the repo untouched", async () => {
    const r = repo(history(""));
    const before = snapshot(r.dir);
    const llm = byMessage();

    const report = await resurrect(r.dir, opts, { llm });

    expect(report.status).toBe("ok");
    expect(report.baseSha).toBe(r.shas[3]);
    expect(report.entries.map((e) => [e.message, e.label])).toEqual([
      ["fix: b", "escaped"],
      ["fix: a", "buried"],
    ]);
    expect(report.entries[0]!.filesReverted).toEqual(["src/b.js"]);
    // The root commit is not scanned, so three commits are Candidates.
    expect(report.rejected.map((x) => x.message)).toEqual(["feat: unrelated"]);
    expect(report.totals).toMatchObject({
      commitsScanned: 3,
      candidates: 3,
      rejectedByLlm: 1,
      processed: 2,
      escaped: 1,
      buried: 1,
      lost: 0,
      unguarded: 0,
    });
    for (const e of report.entries) expect(r.shas).toContain(e.sha);
    expect(report.droppedUnverified).toEqual([]);

    expect(snapshot(r.dir)).toEqual(before);
    expect(worktreeCount(r.dir)).toBe(1);
  });

  it("stops at limit confirmed fixes", async () => {
    const r = repo(history(""));
    const llm = byMessage();
    const report = await resurrect(r.dir, { ...opts, limit: 1 }, { llm });
    expect(report.entries.map((e) => e.message)).toEqual(["fix: b"]);
    expect(report.totals.unchecked).toBe(report.totals.candidates - llm.calls.length);
  });

  it("stops at maxLlmChecks and counts the rest as unchecked", async () => {
    const r = repo(history(""));
    const llm = byMessage();
    const report = await resurrect(r.dir, { ...opts, maxLlmChecks: 2 }, { llm });
    expect(llm.calls).toHaveLength(2);
    expect(report.totals.unchecked).toBe(1);
    expect(report.entries.map((e) => e.message)).toEqual(["fix: b"]);
  });

  it("labels a fix lost when a later commit rewrote the fixed lines", async () => {
    const r = repo([
      { message: "init", files: { "check.mjs": "process.exit(0);\n", "src/a.js": "const x = 'BUG';\n" } },
      { message: "fix: a", files: { "src/a.js": "const x = 'ok';\n" } },
      { message: "rewrite", files: { "src/a.js": "const x = 'other';\n" } },
    ]);
    const report = await resurrect(r.dir, opts, { llm: byMessage() });
    const entry = report.entries.find((e) => e.message === "fix: a")!;
    expect(entry.label).toBe("lost");
    expect(entry.lostReason).toBe("revert did not apply");
    expect(worktreeCount(r.dir)).toBe(1);
  });

  it("returns baseline-failed with zero LLM calls when tests fail at HEAD", async () => {
    // HEAD still contains the bug marker, so the baseline run fails.
    const r = repo([
      { message: "init", files: { "check.mjs": check, "src/a.js": "const a = 'BUG';\n" } },
      { message: "fix: other", files: { "src/b.js": "const b = 1;\n" } },
    ]);
    const llm = byMessage();
    const report = await resurrect(r.dir, opts, { llm });

    expect(report.status).toBe("baseline-failed");
    expect(llm.calls).toHaveLength(0);
    expect(report.baseline?.passed).toBe(false);
    expect(report.baseline?.reason).toContain("tests failed");
    expect(report.entries).toEqual([]);
    expect(worktreeCount(r.dir)).toBe(1);
  });
});

describe("resurrect in a repo with no test script", () => {
  it("reports no-tests, creates no worktree, and lists Confirmed fixes as unguarded", async () => {
    const r = repo(noTestHistory());
    const before = snapshot(r.dir);
    const seen: number[] = [];
    const inner = byMessage();
    const llm: FakeLlm = {
      calls: inner.calls,
      async complete(system, user) {
        seen.push(worktreeCount(r.dir));
        return inner.complete(system, user);
      },
    };

    // No testCommand: the test-suite check applies.
    const report = await resurrect(r.dir, {}, { llm });

    expect(report.status).toBe("no-tests");
    expect(report.entries).toEqual([]);
    expect(report.baseline).toBeUndefined();
    expect(report.deps).toEqual({ method: "none", workspace: false });
    expect(report.unguarded.map((u) => u.message)).toEqual(["fix: b", "fix: a"]);
    for (const u of report.unguarded) {
      expect(r.shas).toContain(u.sha);
      expect(u.files.length).toBeGreaterThan(0);
    }
    expect(report.unguarded[0]!.files).toEqual(["src/b.js"]);
    expect(report.totals).toMatchObject({ unguarded: 2, processed: 0, escaped: 0, buried: 0, lost: 0 });
    expect(report.droppedUnverified).toEqual([]);

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((n) => n === 1)).toBe(true);
    expect(worktreeCount(r.dir)).toBe(1);
    expect(snapshot(r.dir)).toEqual(before);
  });

  it("runs normally with an explicit testCommand", async () => {
    const r = repo(noTestHistory());
    const report = await resurrect(r.dir, opts, { llm: byMessage() });

    expect(report.status).toBe("ok");
    expect(report.unguarded).toEqual([]);
    expect(report.baseline?.passed).toBe(true);
    expect(report.entries.map((e) => [e.message, e.label])).toEqual([
      ["fix: b", "escaped"],
      ["fix: a", "buried"],
    ]);
    expect(worktreeCount(r.dir)).toBe(1);
  });
});

const LLM_VARS = ["HADES_LLM_BASE_URL", "HADES_LLM_API_KEY", "HADES_LLM_MODEL"];

function clearLlmEnv(): Map<string, string | undefined> {
  const saved = new Map<string, string | undefined>();
  for (const name of LLM_VARS) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  return saved;
}

function restoreLlmEnv(saved: Map<string, string | undefined>): void {
  for (const name of LLM_VARS) {
    const value = saved.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

describe("resurrect host-chosen fixes", () => {
  it("summons exactly the chosen SHAs, skips the LLM and reports host", async () => {
    const r = repo(history(""));
    const llm = byMessage();
    const target = r.shas[2]!;
    const report = await resurrect(r.dir, { ...opts, shas: [target] }, { llm });

    expect(report.confirmation).toBe("host");
    expect(llm.calls).toHaveLength(0);
    expect(report.entries.map((e) => e.sha)).toEqual([target]);
    expect(report.entries[0]!.llmReason).toBe("chosen by the host");
    expect(worktreeCount(r.dir)).toBe(1);
  });

  it("accepts short SHAs and applies the limit", async () => {
    const r = repo(history(""));
    const report = await resurrect(
      r.dir,
      { ...opts, shas: [r.shas[2]!.slice(0, 7), r.shas[1]!.slice(0, 7)], limit: 1 },
      { llm: byMessage() },
    );
    expect(report.confirmation).toBe("host");
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]!.sha).toBe(r.shas[2]);
  });

  it("rejects unknown SHAs before any worktree or LLM call", async () => {
    const r = repo(history(""));
    const llm = byMessage();
    await expect(resurrect(r.dir, { ...opts, shas: ["deadbee", r.shas[1]!] }, { llm })).rejects.toThrow(
      /Unknown or ambiguous SHA\(s\): unknown deadbee/,
    );
    expect(llm.calls).toHaveLength(0);
    expect(worktreeCount(r.dir)).toBe(1);
  });

  it("summons host-chosen fixes even when the scan selected none", async () => {
    const specs: CommitSpec[] = [{ message: "init", files: { "check.mjs": "process.exit(0);\n", "src/a.js": "const a = 1;\n" } }];
    for (let i = 0; i < 54; i++) {
      specs.push({ message: `chore step ${i}`, files: { "src/a.js": `const a = ${i + 2};\n` } });
    }
    const r = repo(specs);
    const llm = byMessage();
    const report = await resurrect(r.dir, { ...opts, shas: [r.shas[10]!] }, { llm });
    expect(report.confirmation).toBe("host");
    expect(llm.calls).toHaveLength(0);
    expect(report.entries.map((e) => e.sha)).toEqual([r.shas[10]]);
    expect(worktreeCount(r.dir)).toBe(1);
  });
});

describe("resurrect without an LLM", () => {
  it("summons message-rule fixes by rules and warns about diff-review-only commits", async () => {
    const saved = clearLlmEnv();
    try {
      const r = repo(history(""));
      const report = await resurrect(r.dir, opts);
      expect(report.confirmation).toBe("rules");
      expect(report.entries.map((e) => [e.message, e.label])).toEqual([
        ["fix: b", "escaped"],
        ["fix: a", "buried"],
      ]);
      for (const e of report.entries) {
        expect(e.llmReason).toBe("not checked: no LLM configured");
      }
      expect(report.warnings.some((w) => w.includes("choose fixes with summon and pass shas"))).toBe(true);
      expect(worktreeCount(r.dir)).toBe(1);
    } finally {
      restoreLlmEnv(saved);
    }
  });

  it("lists rules-chosen fixes as unguarded when there is no test suite", async () => {
    const saved = clearLlmEnv();
    try {
      const r = repo(noTestHistory());
      const report = await resurrect(r.dir, {});
      expect(report.status).toBe("no-tests");
      expect(report.confirmation).toBe("rules");
      expect(report.unguarded.map((u) => u.message)).toEqual(["fix: b", "fix: a"]);
      for (const u of report.unguarded) {
        expect(u.llmReason).toBe("not checked: no LLM configured");
      }
    } finally {
      restoreLlmEnv(saved);
    }
  });

  it("warns and uses the rules path when the LLM is partly configured", async () => {
    const saved = clearLlmEnv();
    try {
      process.env["HADES_LLM_BASE_URL"] = "http://localhost:9";
      const r = repo(history(""));
      const report = await resurrect(r.dir, opts);
      expect(report.confirmation).toBe("rules");
      expect(
        report.warnings.some((w) => w.includes("HADES_LLM_API_KEY") && w.includes("HADES_LLM_MODEL")),
      ).toBe(true);
      expect(report.entries.map((e) => e.message)).toEqual(["fix: b", "fix: a"]);
    } finally {
      restoreLlmEnv(saved);
    }
  });

  it("reports llm confirmation when the engine LLM chose the fixes", async () => {
    const r = repo(history(""));
    const report = await resurrect(r.dir, opts, { llm: byMessage() });
    expect(report.confirmation).toBe("llm");
  });

  it("keeps a failing LLM's key out of warnings and errors", async () => {
    const saved = clearLlmEnv();
    const key = `HADES-KEY-${Date.now().toString(36)}`;
    let previous: string | undefined;
    try {
      previous = process.env["HADES_LLM_API_KEY"];
      process.env["HADES_LLM_API_KEY"] = key;
      const failing: LlmClient = {
        complete: async () => {
          throw new LlmNetworkError(`boom ${key} down`);
        },
      };
      const r = repo(history(""));
      const report = await resurrect(r.dir, opts, { llm: failing });
      expect(report.confirmation).toBe("rules");
      expect(report.entries.map((e) => e.message)).toEqual(["fix: b", "fix: a"]);
      for (const warning of report.warnings) expect(warning).not.toContain(key);
      for (const note of report.llmErrors) expect(note.reason).not.toContain(key);
      // The whole report, including llmReason on entries, must be free of the key.
      expect(JSON.stringify(report)).not.toContain(key);

      // Same for the no-tests path (unguarded fixes keep the fallback llmReason).
      const noTests = repo(noTestHistory());
      const noTestsReport = await resurrect(noTests.dir, {}, { llm: failing });
      expect(noTestsReport.status).toBe("no-tests");
      expect(noTestsReport.unguarded.length).toBeGreaterThan(0);
      expect(JSON.stringify(noTestsReport)).not.toContain(key);
    } finally {
      if (previous === undefined) delete process.env["HADES_LLM_API_KEY"];
      else process.env["HADES_LLM_API_KEY"] = previous;
      restoreLlmEnv(saved);
    }
  });
});

describe("resurrect nothing-to-revert candidates", () => {
  const skippedHistory = (): CommitSpec[] => [
    ...history("").slice(0, 2),
    { message: "fix: docs typo", files: { "README.md": "# docs\n" } },
    { message: "fix: test only", files: { "src/a.test.js": "test('a');\n" } },
  ];
  const warningText = "2 candidate(s) skipped: nothing to revert (only test or non-code files changed)";

  it("rules path: skips them before the rules filter and before limit", async () => {
    const r = repo(skippedHistory());
    const report = await resurrect(r.dir, { ...opts, limit: 1 }, { llm: null });
    expect(report.confirmation).toBe("rules");
    // Without the skip, limit 1 would be spent on the newest docs or test-only fix.
    expect(report.entries.map((e) => e.message)).toEqual(["fix: a"]);
    expect(report.totals.skippedNothingToRevert).toBe(2);
    expect(report.warnings.filter((w) => w.includes("nothing to revert"))).toEqual([warningText]);
    expect(report.totals.lost).toBe(0);
    expect(report.totals.unchecked).toBe(0);
  });

  it("LLM path: the fake LLM never receives them", async () => {
    const r = repo(skippedHistory());
    const llm = byMessage();
    const report = await resurrect(r.dir, opts, { llm });
    expect(report.totals.skippedNothingToRevert).toBe(2);
    expect(report.warnings).toContain(warningText);
    for (const call of llm.calls) {
      expect(call.user).not.toContain("fix: docs typo");
      expect(call.user).not.toContain("fix: test only");
      expect(call.user).not.toContain(r.shas[2]!);
      expect(call.user).not.toContain(r.shas[3]!);
    }
    expect(llm.calls).toHaveLength(1);
    expect(report.entries.map((e) => e.message)).toEqual(["fix: a"]);
  });

  it("adds no warning and no total when nothing is skipped", async () => {
    const r = repo(history(""));
    const report = await resurrect(r.dir, opts, { llm: byMessage() });
    expect(report.totals.skippedNothingToRevert).toBeUndefined();
    expect(report.warnings.some((w) => w.includes("nothing to revert"))).toBe(false);
  });

  it("host SHAs are still summoned and labelled lost", async () => {
    const r = repo(skippedHistory());
    const llm = byMessage();
    const report = await resurrect(r.dir, { ...opts, shas: [r.shas[2]!] }, { llm });
    expect(llm.calls).toHaveLength(0);
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]).toMatchObject({ label: "lost", lostReason: "no source files to revert" });
    expect(report.totals.skippedNothingToRevert).toBeUndefined();
    expect(report.warnings.some((w) => w.includes("nothing to revert"))).toBe(false);
  });

  it("costs one git call in total, however many commits are skipped", async () => {
    const countCalls = async (commits: CommitSpec[]): Promise<number> => {
      const r = repo(commits);
      const before = gitCallCount();
      await resurrect(r.dir, { ...opts, testCommand: "node check.mjs" }, { llm: null });
      return gitCallCount() - before;
    };
    const base = skippedHistory().slice(0, 3);
    const few = await countCalls(base);
    const many = await countCalls([
      ...base,
      { message: "fix: docs again", files: { "README.md": "# more\n" } },
      { message: "fix: docs more", files: { "README.md": "# most\n" } },
      { message: "fix: more tests", files: { "src/b.test.js": "test('b');\n" } },
    ]);
    expect(many).toBe(few);
  });
});