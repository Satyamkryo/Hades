import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readArchiveInputs } from "../src/archive/inputs.js";
import { buildSteeringFile, STEERING_MAX_CHARS } from "../src/archive/steering.js";
import { reportPath } from "../src/report/store.js";
import { judge } from "../src/review/judge.js";
import { submitOmens } from "../src/review/submit.js";
import { saveWarding } from "../src/ward/report-store.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("buildSteeringFile", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds the expected sections with no free text from commits, Omens or Findings", async () => {
    const r = makeRepo([
      { message: "add app", files: { "src/app.js": "const a = 1;\n" } },
      { message: "fix crash when a is null", files: { "src/app.js": "const a = 2;\n" } },
      { message: "fix off-by-one in app", files: { "src/app.js": "const a = 3;\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const fixSha = r.shas[1] ?? "";

    const underworldFile = reportPath(r.dir, r.shas[2] ?? "", new Date(), hadesHome);
    mkdirSync(path.dirname(underworldFile), { recursive: true });
    writeFileSync(
      underworldFile,
      JSON.stringify({ repo: r.dir, entries: [{ sha: fixSha, label: "escaped", filesReverted: ["src/app.js"] }] }),
    );
    const backdated = new Date("2020-06-15T12:00:00Z");
    utimesSync(underworldFile, backdated, backdated);

    writeFileSync(path.join(r.dir, "src", "app.js"), "const a = 4;\n");
    const first = await judge(r.dir, { target: { kind: "uncommitted" } }, { hadesHome, host: null, llm: null, env: {} });
    if (first.empty) throw new Error("expected a page");
    await submitOmens(
      first.judgmentId,
      [
        {
          file: "src/app.js",
          lines: [1, 1],
          severity: "warning",
          title: "Check the wobble handler",
          explanation: "The wobble overflows its buffer.",
        },
      ],
      "First walkthrough.",
      { hadesHome, env: {} },
    );
    const second = await judge(r.dir, { target: { kind: "uncommitted" } }, { hadesHome, host: null, llm: null, env: {} });
    if (second.empty) throw new Error("expected a page");
    await submitOmens(
      second.judgmentId,
      [
        {
          file: "src/app.js",
          lines: [1, 1],
          severity: "critical",
          title: "Fix the wobble handler",
          explanation: "The wobble corrupts state.",
        },
      ],
      "Second walkthrough.",
      { hadesHome, env: {} },
    );

    await saveWarding(
      hadesHome,
      r.dir,
      {
        head: r.shas[2] ?? null,
        createdAt: new Date().toISOString(),
        osvMode: "online",
        scanners: [
          { scanner: "opengrep", status: "ran", durationMs: 5, findings: 1 },
          { scanner: "osv", status: "ran", durationMs: 5, findings: 1 },
          { scanner: "gitleaks", status: "ran", durationMs: 5, findings: 1 },
        ],
        counts: { filesScanned: 1, bytesScanned: 2, secretFilesInPlace: 0, skipped: {} },
        configFilesIgnored: { paths: [], more: 0 },
        findings: [
          {
            id: "f1",
            scanner: "opengrep",
            ruleId: "hades.js.eval-input",
            severity: "ERROR",
            file: "src/app.js",
            lines: [40, 40],
            message: "Call the frobnicate cleanup here",
          },
          { id: "f2", scanner: "osv", ruleId: "GHSA-x", severity: "HIGH", file: "package-lock.json", lines: null, message: "vuln" },
          {
            id: "f3",
            scanner: "gitleaks",
            ruleId: "generic-api-key",
            severity: null,
            file: "src/app.js",
            lines: [1, 1],
            message: "leak",
          },
        ],
        layout: [],
        warnings: [],
        incomplete: false,
        pending: [],
        layoutVersion: 1,
      },
      Date.now(),
    );

    const inputs = await readArchiveInputs(r.dir, { hadesHome });
    const { content, patternsDropped } = buildSteeringFile(inputs);
    expect(patternsDropped).toBe(0);

    const lines = content.split("\n");
    expect(lines.slice(0, 5)).toEqual([
      "---",
      "inclusion: fileMatch",
      'fileMatchPattern: ["src/app.js",".gitignore"]',
      "---",
      "<!-- hades-archive:v1 steering -->",
    ]);
    expect(content).toContain("# Bug history (Hades Archive)");
    expect(content).toContain(`from HEAD ${(r.shas[2] ?? "").slice(0, 7)}.`);
    expect(content).toContain("## Most haunted files");
    expect(content).toContain(`- src/app.js: score ${inputs.haunted[0]?.score}, 2 fixes, 0 reverts (`);
    expect(content).toContain(fixSha.slice(0, 7));
    expect(content).toContain("## Escaped souls (the current tests would not catch these bugs if they came back)");
    expect(content).toContain(`- ${fixSha.slice(0, 7)} (`);
    expect(content).toContain("## Recurring Omen themes");
    expect(content).toContain("1 critical, 1 warning in 2 Judgments");
    expect(content).toContain("## Open Warding findings (report of ");
    expect(content).not.toContain("not the current HEAD");
    expect(content).toContain("- opengrep hades.js.eval-input: src/app.js line 40");
    expect(content).toContain("- osv GHSA-x: package-lock.json\n");
    expect(content).not.toContain("line 0");
    expect(content).toContain("- gitleaks: 1 finding, not listed here. Run ward_report to see it.");
    expect(content).toContain(
      "Written by Hades on request. Refresh or remove it with Hades. Evidence: git history and the Hades reports under ~/.hades.",
    );

    // No free text from commits, Omens or Findings: only counts, SHAs, dates,
    // paths, rule ids, severities, judgmentIds and fixed sentences.
    for (const forbidden of [
      "crash when a is null",
      "off-by-one in app",
      "wobble",
      "frobnicate",
      "walkthrough",
    ]) {
      expect(content).not.toContain(forbidden);
    }

    expect(content.length).toBeLessThanOrEqual(STEERING_MAX_CHARS);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
