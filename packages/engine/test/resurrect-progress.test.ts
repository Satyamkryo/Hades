import { afterEach, describe, expect, it } from "vitest";
import type { ProgressEvent } from "../src/config.js";
import { resurrect } from "../src/resurrect.js";
import { answer, createFakeLlm, type FakeLlm } from "./helpers/fake-llm.js";
import { makeRepo, type CommitSpec, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

function repo(commits: CommitSpec[]): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  return r;
}

const check = `import fs from "node:fs";
if (fs.readFileSync("src/a.js", "utf8").includes("BUG")) { console.log("bug present"); process.exit(1); }
`;

function history(): CommitSpec[] {
  return [
    { message: "init", files: { "check.mjs": check, "src/a.js": "const a = 'BUG';\n", "src/b.js": "const b = 'BUGB';\n" } },
    { message: "fix: a", files: { "src/a.js": "const a = 'ok';\n" } },
    { message: "fix: b", files: { "src/b.js": "const b = 'ok';\n" } },
    { message: "feat: unrelated", files: { "src/c.js": "const c = 1;\n" } },
  ];
}

const opts = { testCommand: "node check.mjs", timeoutMs: 30_000, installTimeoutMs: 20_000 };

/** Small repos run in diff-review mode, so the fake LLM confirms by message. */
const byMessage = (): FakeLlm =>
  createFakeLlm((user) => (user.includes("fix: ") ? answer(true, "it fixes a bug") : answer(false, "not a fix")));

describe("resurrect onProgress", () => {
  it("emits scan, baseline, choose, summon start/done and done in order with totals", async () => {
    const r = repo(history());
    const llm = byMessage();
    const events: ProgressEvent[] = [];
    const report = await resurrect(r.dir, opts, { llm, onProgress: (e) => events.push(e) });

    expect(report.entries).toHaveLength(2);
    const kinds = events.map((e) => (e.phase === "summon" ? `summon-${e.state}` : e.phase));
    expect(kinds).toEqual([
      "scan",
      "baseline",
      "choose",
      "summon-start",
      "summon-done",
      "summon-start",
      "summon-done",
      "done",
    ]);

    expect(events[0]).toEqual({ phase: "scan", commitsScanned: 3, candidates: 3 });
    expect(events[2]).toEqual({ phase: "choose", confirmation: "llm" });

    const starts = events.filter((e) => e.phase === "summon" && e.state === "start");
    const dones = events.filter((e) => e.phase === "summon" && e.state === "done");
    expect(starts).toHaveLength(2);
    expect(dones).toHaveLength(2);
    for (const [i, e] of starts.entries()) {
      if (e.phase === "summon" && e.state === "start") {
        expect(e.index).toBe(i);
        expect(e.total).toBe(2);
      }
    }
    const doneShas = dones.map((e) => (e.phase === "summon" && e.state === "done" ? e.sha : ""));
    expect(doneShas).toEqual(report.entries.map((entry) => entry.sha));
    const doneLabels = dones.map((e) =>
      e.phase === "summon" && e.state === "done" ? e.label : "",
    );
    expect(doneLabels).toEqual(report.entries.map((entry) => entry.label));
  });

  it("emits scan, choose and done with no summon events when there are no tests", async () => {
    const r = repo([
      { message: "init", files: { "src/a.js": "const a = 1;\n" } },
      { message: "fix: a", files: { "src/a.js": "const a = 2;\n" } },
    ]);
    const events: ProgressEvent[] = [];
    const report = await resurrect(r.dir, {}, { llm: byMessage(), onProgress: (e) => events.push(e) });

    expect(report.status).toBe("no-tests");
    expect(events.map((e) => e.phase)).toEqual(["scan", "choose", "done"]);
    expect(events[1]).toEqual({ phase: "choose", confirmation: "llm" });
  });

  it("ignores a throwing listener and still completes the run", async () => {
    const r = repo(history());
    const report = await resurrect(r.dir, opts, {
      llm: byMessage(),
      onProgress: () => {
        throw new Error("listener boom");
      },
    });
    expect(report.status).toBe("ok");
    expect(report.entries).toHaveLength(2);
  });

  it("carries no message text or test output", async () => {
    const r = repo(history());
    const events: ProgressEvent[] = [];
    await resurrect(r.dir, opts, { llm: byMessage(), onProgress: (e) => events.push(e) });
    const dumped = JSON.stringify(events);
    expect(dumped).not.toContain("fix: b");
    expect(dumped).not.toContain("feat: unrelated");
    expect(dumped).not.toContain("bug present");
    expect(dumped).not.toContain("unrelated");
  });
});
