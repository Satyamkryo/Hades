import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verdictsDir } from "../src/home/layout.js";
import type { Omen } from "../src/review/omen-schema.js";
import { updateVerdict } from "../src/review/verdict-store.js";
import { makeBrief } from "./helpers/judgment-brief.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const omen = (title: string): Omen => ({
  file: "a.js", side: "new", lines: [1, 1], severity: "warning", title, explanation: "x",
  evidence: [{ kind: "escaped", sha: "b".repeat(40) }],
});

describe("updateVerdict", () => {
  it("two merges into one verdict keep all Omens, and derived fields are not stored", async () => {
    const r = makeRepo([{ message: "one", files: { "a.js": "x\n" } }]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const brief = makeBrief(r.dir, []);
    const add = (title: string, summary?: string) =>
      updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({
        accepted: [omen(title)], ...(summary ? { summary } : {}), write: true, value: null,
      }));
    const [one, two] = await Promise.all([add("first", "walkthrough"), add("second")]);
    expect(one.saved && two.saved).toBe(true);
    const dir = verdictsDir(hadesHome, r.dir);
    expect(readdirSync(dir)).toEqual([`${brief.judgmentId}.json`]); // no lock or temp file left
    const text = readFileSync(path.join(dir, `${brief.judgmentId}.json`), "utf8");
    const verdict = JSON.parse(text) as { omens: { id: string; title: string }[]; summary: string; counts: unknown };
    expect(verdict.omens.map((o) => o.id)).toEqual(["o1", "o2"]);
    expect(verdict.omens.map((o) => o.title).sort()).toEqual(["first", "second"]);
    expect(verdict.summary).toBe("walkthrough");
    expect(verdict.counts).toEqual({ critical: 0, warning: 2, nitpick: 0 });
    expect(text).not.toContain("escapedSoul");
    expect(text).not.toContain("agentPrompt");
  });

  it("tells the caller what to do when the saved verdict is not valid, and leaves the file alone", async () => {
    const r = makeRepo([{ message: "one", files: { "a.js": "x\n" } }]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const brief = makeBrief(r.dir, []);
    const dir = verdictsDir(hadesHome, r.dir);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${brief.judgmentId}.json`);
    writeFileSync(file, '{"schemaVersion":1}');
    await expect(
      updateVerdict(hadesHome, brief, { now: Date.now() }, async () => ({ accepted: [omen("x")], write: true, value: null })),
    ).rejects.toThrow(
      "the saved verdict for this Judgment is not valid, so new Omens were not added; call judge again to start a new Judgment",
    );
    expect(readFileSync(file, "utf8")).toBe('{"schemaVersion":1}');
    expect(readdirSync(dir)).toEqual([`${brief.judgmentId}.json`]); // no lock left
  });
});