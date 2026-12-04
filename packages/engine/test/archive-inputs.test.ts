import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readArchiveInputs } from "../src/archive/inputs.js";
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

describe("readArchiveInputs", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads haunted files, escaped souls, themes and findings from fixtures", async () => {
    const r = makeRepo([
      { message: "add app", files: { "src/app.js": "const a = 1;\n" } },
      { message: "fix crash when a is null", files: { "src/app.js": "const a = 2;\n" } },
      { message: "fix off-by-one in app", files: { "src/app.js": "const a = 3;\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const fixSha = r.shas[1] ?? "";

    // An escaped soul for the first fix commit, via a minimal Underworld report file.
    // The mtime is backdated: the report date still comes from the timestamp in the file name.
    const underworldFile = reportPath(r.dir, r.shas[2] ?? "", new Date(), hadesHome);
    mkdirSync(path.dirname(underworldFile), { recursive: true });
    writeFileSync(
      underworldFile,
      JSON.stringify({ repo: r.dir, entries: [{ sha: fixSha, label: "escaped", filesReverted: ["src/app.js"] }] }),
    );
    const backdated = new Date("2020-06-15T12:00:00Z");
    utimesSync(underworldFile, backdated, backdated);

    // Two verdicts with accepted Omens on the same file and different severities.
    writeFileSync(path.join(r.dir, "src", "app.js"), "const a = 4;\n");
    const first = await judge(r.dir, { target: { kind: "uncommitted" } }, { hadesHome, host: null, llm: null, env: {} });
    if (first.empty) throw new Error("expected a page");
    await submitOmens(
      first.judgmentId,
      [{ file: "src/app.js", lines: [1, 1], severity: "warning", title: "Check a", explanation: "Why." }],
      "First walkthrough.",
      { hadesHome, env: {} },
    );
    const second = await judge(r.dir, { target: { kind: "uncommitted" } }, { hadesHome, host: null, llm: null, env: {} });
    if (second.empty) throw new Error("expected a page");
    await submitOmens(
      second.judgmentId,
      [{ file: "src/app.js", lines: [1, 1], severity: "critical", title: "Fix a", explanation: "Why." }],
      "Second walkthrough.",
      { hadesHome, env: {} },
    );

    // A whole-repo Warding report: one Opengrep, one OSV and one gitleaks Finding.
    const opengrepFinding = {
      id: "f1",
      scanner: "opengrep",
      ruleId: "hades.js.eval-input",
      severity: "ERROR",
      file: "src/app.js",
      lines: [40, 40],
      message: "eval",
    };
    const osvFinding = {
      id: "f2",
      scanner: "osv",
      ruleId: "GHSA-x",
      severity: "HIGH",
      file: "package-lock.json",
      lines: null,
      message: "vuln",
    };
    const gitleaksFinding = {
      id: "f3",
      scanner: "gitleaks",
      ruleId: "generic-api-key",
      severity: null,
      file: "src/app.js",
      lines: [1, 1],
      message: "leak",
    };
    const savedWarding = await saveWarding(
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
        findings: [opengrepFinding, osvFinding, gitleaksFinding],
        layout: [],
        warnings: [],
        incomplete: false,
        pending: [],
        layoutVersion: 1,
      },
      Date.now(),
    );

    const inputs = await readArchiveInputs(r.dir, { hadesHome });

    const haunted = inputs.haunted.find((f) => f.path === "src/app.js");
    expect(haunted).toBeDefined();
    expect(haunted!.fixes).toBe(2);
    expect(haunted!.shas.length).toBeGreaterThan(0);
    for (const s of haunted!.shas) {
      expect(s.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(s.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }

    expect(inputs.escaped).toHaveLength(1);
    expect(inputs.escaped[0]).toMatchObject({ sha: fixSha, files: ["src/app.js"] });
    expect(inputs.escaped[0]!.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The backdated mtime is ignored: the date comes from the file name.
    expect(inputs.escaped[0]!.reportDate).toBe(new Date().toISOString().slice(0, 10));

    expect(inputs.themes).toHaveLength(1);
    expect(inputs.themes[0]).toMatchObject({ path: "src/app.js", warning: 1, critical: 1, judgments: 2 });
    expect(inputs.themes[0]!.judgmentIds.map((j) => j.id)).toEqual([second.judgmentId, first.judgmentId]);

    expect(inputs.warding.findings).toHaveLength(2);
    expect(inputs.warding.findings[0]).toMatchObject({ scanner: "opengrep", ruleId: "hades.js.eval-input" });
    expect(inputs.warding.findings[1]).toEqual({ scanner: "osv", ruleId: "GHSA-x", file: "package-lock.json" });
    expect(inputs.warding.gitleaksCount).toBe(1);
    expect(inputs.warding.wardId).toBe(savedWarding.wardId);
    expect(inputs.warding.reportHead).toBe(r.shas[2] ?? null);

    expect(inputs.inputs.underworldReport?.date).toBe(new Date().toISOString().slice(0, 10));
    expect(inputs.inputs.wardingReport?.wardId).toBe(savedWarding.wardId);
    expect(inputs.inputs.verdicts).toHaveLength(2);

    expect(inputs.droppedSecrets).toBe(0);
    expect(inputs.droppedUnsafe).toBe(0);

    // A report file without a timestamp falls back to its mtime.
    const manualFile = path.join(path.dirname(underworldFile), "manual.json");
    renameSync(underworldFile, manualFile);
    utimesSync(manualFile, backdated, backdated);
    const reread = await readArchiveInputs(r.dir, { hadesHome });
    expect(reread.inputs.underworldReport).toEqual({ name: "manual.json", date: "2020-06-15" });
    expect(reread.escaped[0]?.reportDate).toBe("2020-06-15");

    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
