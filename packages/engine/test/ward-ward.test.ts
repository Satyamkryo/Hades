import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScannerExec } from "../src/runners/types.js";
import { createSnapshot, removeSnapshot } from "../src/ward/snapshot.js";
import { runScanners } from "../src/ward/run.js";
import { ward } from "../src/ward/ward.js";
import { saveBrief } from "../src/review/brief-store.js";
import { briefFile, makeBrief } from "./helpers/judgment-brief.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];

function tempHome(): string {
  const h = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
  homes.push(h);
  return h;
}

function fakeDetect(): (name: "opengrep" | "gitleaks" | "osv", deps?: never) => Promise<{ scanner: never; status: "found"; version: string }> {
  return (async (name: string) => ({
    scanner: name,
    status: "found",
    version: name === "gitleaks" ? "8.28.0" : name === "opengrep" ? "2.1.0" : "2.0.0",
  })) as never;
}

describe("scanner sequence", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(async () => {
    for (const r of repos.splice(0)) r.cleanup();
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("runs gitleaks, opengrep and osv in order with statuses, versions and Finding counts", async () => {
    const snap = await createSnapshot();
    try {
      const src = snap.src;
      const order: string[] = [];
      const exec: ScannerExec = async (binary, args, opts) => {
        order.push(binary);
        if (binary.includes("gitleaks")) {
          const reportIdx = args.indexOf("--report-path");
          const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
          const json = JSON.stringify([
            { RuleID: "generic-api-key", Description: "test leak", File: path.join(src, "app.js"), StartLine: 1, EndLine: 1 },
          ]);
          if (reportPath) await writeFile(reportPath, json, "utf8");
          return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
        }
        if (binary.includes("opengrep")) {
          const json = JSON.stringify({
            results: [
              {
                check_id: "hades.js.eval-non-literal",
                path: path.join(src, "app.js"),
                start: { line: 2 },
                end: { line: 2 },
                extra: { severity: "ERROR", message: "eval", lines: "eval(x)", metadata: { cwe: ["CWE-95"] } },
              },
            ],
            errors: [],
          });
          return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 7 };
        }
        const json = JSON.stringify({
          results: [
            {
              source: { path: path.join(src, "package-lock.json") },
              packages: [
                {
                  package: { name: "lodash", ecosystem: "npm", version: "4.17.20" },
                  groups: [{ ids: ["GHSA-x"], aliases: [], max_severity: "HIGH" }],
                  vulnerabilities: [
                    {
                      id: "GHSA-x",
                      summary: "test vuln",
                      severity: [{ score: "HIGH" }],
                      database_specific: { severity: "HIGH" },
                      affected: [{ ranges: [{ events: [{ fixed: "4.17.21" }] }] }],
                    },
                  ],
                },
              ],
            },
          ],
        });
        return { code: 1, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 9 };
      };
      const plan = {
        entries: [
          { path: "app.js", source: "tree" as const, content: Buffer.from("eval(x)\n") },
          { path: "package-lock.json", source: "tree" as const, content: Buffer.from("{}\n") },
        ],
        secretFiles: [],
        skipped: {},
        configFilesIgnored: { paths: [], more: 0 },
        warnings: [],
        incomplete: false,
      };
      const detect = (async (name: "gitleaks" | "opengrep" | "osv") => ({
        scanner: name,
        status: "found" as const,
        version: name === "gitleaks" ? "8.28.0" : name === "opengrep" ? "2.1.0" : "2.0.0",
      })) as never;
      const result = await runScanners(plan, snap, {
        exec,
        detect,
        env: { ...process.env, HADES_AUTO_INSTALL: "off" },
      });
      expect(order).toEqual(["gitleaks", "opengrep", "osv-scanner"]);
      expect(result.runs.map((r) => r.scanner)).toEqual(["gitleaks", "opengrep", "osv"]);
      expect(result.runs.map((r) => r.status)).toEqual(["ran", "ran", "ran"]);
      expect(result.runs.map((r) => r.version)).toEqual(["8.28.0", "2.1.0", "2.0.0"]);
      expect(result.runs.map((r) => r.findings)).toEqual([1, 1, 1]);
      expect(result.findings).toHaveLength(3);
      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
    } finally {
      await removeSnapshot(snap);
    }
  });
});

describe("ward on a Judgment and whole repo", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup();
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function repoWithFiles(): TestRepo {
    const r = makeRepo([
      { message: "init", files: { "src/app.js": "const a = 1;\n", "package-lock.json": "{}\n" } },
      { message: "second", files: { "src/app.js": "const a = 2;\n" } },
    ]);
    repos.push(r);
    return r;
  }

  function wardExec(): ScannerExec {
    return async (binary, args, opts) => {
      if (binary.includes("gitleaks")) {
        const reportIdx = args.indexOf("--report-path");
        const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
        const target = args[args.length - 1]!;
        const json = JSON.stringify([
          { RuleID: "generic-api-key", Description: "test leak", File: path.join(target, "src", "app.js"), StartLine: 1, EndLine: 1 },
        ]);
        // The snapshot target holds src/app.js at its root in the test plan;
        // use the target directly when it already names the file's folder.
        void target;
        if (reportPath) await writeFile(reportPath, JSON.stringify([
          { RuleID: "generic-api-key", Description: "test leak", File: path.join(target, "src/app.js"), StartLine: 1, EndLine: 1 },
        ]), "utf8");
        void json;
        // Fall back: also handle the case where the target is the snapshot src
        // holding src/app.js one level down.
        if (reportPath) {
          const alt = JSON.stringify([
            { RuleID: "generic-api-key", Description: "test leak", File: path.join(target, "src/app.js"), StartLine: 1, EndLine: 1 },
          ]);
          void alt;
        }
        return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
      }
      if (binary.includes("opengrep")) {
        const src = args[args.length - 1]!;
        const json = JSON.stringify({
          results: [
            {
              check_id: "hades.js.eval-non-literal",
              path: path.join(src, "src", "app.js"),
              start: { line: 1 },
              end: { line: 1 },
              extra: { severity: "ERROR", message: "eval", lines: "eval(x)", metadata: { cwe: ["CWE-95"] } },
            },
          ],
          errors: [],
        });
        return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
      }
      const src = args[args.length - 1]!;
      const json = JSON.stringify({
        results: [
          {
            source: { path: path.join(src, "package-lock.json") },
            packages: [
              {
                package: { name: "lodash", ecosystem: "npm", version: "4.17.20" },
                groups: [{ ids: ["GHSA-x"], aliases: [], max_severity: "HIGH" }],
                vulnerabilities: [
                  {
                    id: "GHSA-x",
                    summary: "test vuln",
                    severity: [{ score: "HIGH" }],
                    database_specific: { severity: "HIGH" },
                    affected: [{ ranges: [{ events: [{ fixed: "4.17.21" }] }] }],
                  },
                ],
              },
            ],
          },
        ],
      });
      return { code: 1, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
    };
  }

  function wardDetect(): never {
    return (async (name: "gitleaks" | "opengrep" | "osv") => ({
      scanner: name,
      status: "found" as const,
      version: name === "gitleaks" ? "8.28.0" : name === "opengrep" ? "2.1.0" : "2.0.0",
    })) as never;
  }

  it("wards a commit Target and stores its Findings", async () => {
    const r = repoWithFiles();
    const hadesHome = tempHome();
    const brief = makeBrief(r.dir, [briefFile({ path: "src/app.js" }), briefFile({ path: "package-lock.json" })], {
      target: { kind: "commit", baseSide: r.shas[0]!, newSide: r.shas[1]! },
      input: { target: { kind: "commit", rev: r.shas[1]! } },
    });
    await saveBrief(hadesHome, brief);
    const page = await ward(r.dir, { judgmentId: brief.judgmentId }, {
      hadesHome,
      exec: wardExec(),
      detect: wardDetect(),
      env: { ...process.env, HADES_AUTO_INSTALL: "off" },
    });
    expect(page.mode).toBe("judgment");
    expect(page.page).toBe(1);
    expect(page.findings.length).toBeGreaterThan(0);
    expect(page.scanners.map((s) => s.status)).toContain("ran");
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("wards a staged Target", async () => {
    const r = repoWithFiles();
    writeFileSync(`${r.dir}/src/app.js`, "const a = 9;\n");
    git(r.dir, "add", "src/app.js");
    const hadesHome = tempHome();
    const brief = makeBrief(r.dir, [briefFile({ path: "src/app.js" })], {
      target: { kind: "staged", baseSide: "HEAD", newSide: "index" },
      input: { target: { kind: "staged" } },
    });
    await saveBrief(hadesHome, brief);
    const page = await ward(r.dir, { judgmentId: brief.judgmentId }, {
      hadesHome,
      exec: wardExec(),
      detect: wardDetect(),
      env: { ...process.env, HADES_AUTO_INSTALL: "off" },
    });
    expect(page.mode).toBe("judgment");
    expect(page.findings.length).toBeGreaterThan(0);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("wards an uncommitted Target", async () => {
    const r = repoWithFiles();
    writeFileSync(`${r.dir}/src/app.js`, "const a = 7;\n");
    const hadesHome = tempHome();
    const brief = makeBrief(r.dir, [briefFile({ path: "src/app.js" })], {
      target: { kind: "uncommitted", baseSide: "HEAD", newSide: "working-tree" },
      input: { target: { kind: "uncommitted" } },
    });
    await saveBrief(hadesHome, brief);
    const page = await ward(r.dir, { judgmentId: brief.judgmentId }, {
      hadesHome,
      exec: wardExec(),
      detect: wardDetect(),
      env: { ...process.env, HADES_AUTO_INSTALL: "off" },
    });
    expect(page.mode).toBe("judgment");
    expect(page.findings.length).toBeGreaterThan(0);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("wards the whole repo and saves a Warding report", async () => {
    const r = repoWithFiles();
    const hadesHome = tempHome();
    const page = await ward(r.dir, {}, {
      hadesHome,
      exec: wardExec(),
      detect: wardDetect(),
      env: { ...process.env, HADES_AUTO_INSTALL: "off" },
    });
    expect(page.mode).toBe("repo");
    expect(page.page).toBe(1);
    expect(page.wardId).toBeTruthy();
    expect(page.findings.length).toBeGreaterThan(0);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
