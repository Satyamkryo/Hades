import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { judge } from "../src/review/judge.js";
import { readLatestVerdict } from "../src/review/report.js";
import { submitOmens } from "../src/review/submit.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("submitOmens and readLatestVerdict", () => {
  it("saves accepted Omens of a Stored brief and the latest verdict returns them", async () => {
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\nb\nc\n" } }]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const page = await judge(r.dir, { target: { kind: "uncommitted" } }, { hadesHome, host: null, llm: null, env: {} });
    if (page.empty) throw new Error("expected a page");

    const result = await submitOmens(
      page.judgmentId,
      [
        { file: "calc.js", lines: [2, 2], severity: "warning", title: "Check b", explanation: "Why.", quote: "b changed" },
        { file: "calc.js", lines: [99, 99], severity: "nitpick", title: "Nowhere", explanation: "Why." },
      ],
      "A short walkthrough.",
      { hadesHome, env: {} },
    );
    expect(result.accepted).toMatchObject([{ index: 0, id: "o1", severity: "warning", escapedSoul: false, saved: true }]);
    expect(result.rejected).toMatchObject([{ index: 1, code: "lines-not-in-diff" }]);
    expect(result.summaryStored).toBe(true);
    expect(result.counts).toEqual({ critical: 0, warning: 1, nitpick: 0 });
    expect(result.verdictPath).not.toBeNull();

    const latest = await readLatestVerdict(r.dir, { hadesHome });
    if (!latest.found) throw new Error("expected a verdict");
    expect(latest.verdict.summary).toBe("A short walkthrough.");
    expect(latest.omens.map((o) => [o.id, o.title, o.escapedSoul])).toEqual([["o1", "Check b", false]]);
    expect(latest.omens[0]!.agentPrompt).toContain("Check b");
    expect(latest.headMatches).toBe(true);
    expect(latest.path).toBe(result.verdictPath);
  });
});
