import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScannerExec, ScannerName } from "../src/runners/types.js";
import { readWardReport } from "../src/ward/report.js";
import { ward } from "../src/ward/ward.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("readWardReport", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns page 1 with headMatches true after a whole-repo ward", async () => {
    const repo = makeRepo([
      { message: "init", files: { "src/app.js": "const a = 1;\n", "package-lock.json": "{}\n" } },
    ]);
    repos.push(repo);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);

    const exec: ScannerExec = async (binary, args) => {
      if (binary.includes("gitleaks")) {
        const reportIdx = args.indexOf("--report-path");
        const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
        const target = args[args.length - 1]!;
        if (reportPath) {
          await writeFile(
            reportPath,
            JSON.stringify([
              { RuleID: "generic-api-key", Description: "test leak", File: path.join(target, "src/app.js"), StartLine: 1, EndLine: 1 },
            ]),
            "utf8",
          );
        }
        return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
      }
      if (binary.includes("opengrep")) {
        const src = args[args.length - 1]!;
        return {
          code: 0,
          timedOut: false,
          aborted: false,
          tooLarge: false,
          stdout: JSON.stringify({
            results: [
              {
                check_id: "hades.js.eval-non-literal",
                path: path.join(src, "src/app.js"),
                start: { line: 1 },
                end: { line: 1 },
                extra: { severity: "ERROR", message: "eval", lines: "eval(x)", metadata: { cwe: ["CWE-95"] } },
              },
            ],
            errors: [],
          }),
          stderrTail: "",
          durationMs: 5,
        };
      }
      const src = args[args.length - 1]!;
      return {
        code: 1,
        timedOut: false,
        aborted: false,
        tooLarge: false,
        stdout: JSON.stringify({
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
        }),
        stderrTail: "",
        durationMs: 5,
      };
    };
    const detect = (async (name: "gitleaks" | "opengrep" | "osv") => ({
      scanner: name,
      status: "found" as const,
      version: name === "gitleaks" ? "8.28.0" : name === "opengrep" ? "2.1.0" : "2.0.0",
    })) as never;

    const page = await ward(repo.dir, {}, {
      hadesHome,
      exec,
      detect,
      env: { ...process.env, HADES_AUTO_INSTALL: "off" },
    });
    expect(page.mode).toBe("repo");
    expect(page.wardId).toBeTruthy();

    const reread = await readWardReport(repo.dir, {}, { hadesHome });
    expect(reread.found).toBe(true);
    if (!reread.found) return;
    expect(reread.page).toBe(1);
    expect(reread.headMatches).toBe(true);
    expect(reread.wardId).toBe(page.wardId);
    expect(reread.findings.length).toBe(page.findings.length);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("repeats the stored run's scanners in the retry input when a scanner is pending", async () => {
    const repo = makeRepo([
      { message: "init", files: { "src/app.js": "const a = 1;\n", "package-lock.json": "{}\n" } },
    ]);
    repos.push(repo);
    const hadesHome = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
    homes.push(hadesHome);

    const exec: ScannerExec = async () => ({
      code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5,
    });
    const detect = (async (name: ScannerName) => ({
      scanner: name,
      status: "found" as const,
      version: "1.0.0",
    })) as never;
    const resolve = (async (name: ScannerName) =>
      name === "opengrep"
        ? {
            scanner: name,
            status: "downloading" as const,
            version: "2.1.0",
            download: { version: "2.1.0", bytes: 10, total: 100, byOtherProcess: false },
          }
        : { scanner: name, status: "found" as const, version: "1.0.0" }) as never;

    const page = await ward(repo.dir, { scanners: ["opengrep"] }, {
      hadesHome,
      exec,
      detect,
      resolve,
      env: { ...process.env, HADES_AUTO_INSTALL: "off" },
    });
    expect(page.mode).toBe("repo");
    expect(page.pending).toEqual(["opengrep"]);
    expect(page.retry).toEqual({
      tool: "ward",
      input: { repo: repo.dir, scanners: ["opengrep"] },
      afterSeconds: 60,
    });

    // The stored report cannot know a timeout, but it must not retry as a
    // full run: the retry repeats the stored run's requested scanners.
    const reread = await readWardReport(repo.dir, {}, { hadesHome });
    expect(reread.found).toBe(true);
    if (!reread.found) return;
    expect(reread.retry).toEqual({
      tool: "ward",
      input: { repo: repo.dir, scanners: ["opengrep"] },
      afterSeconds: 60,
    });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
