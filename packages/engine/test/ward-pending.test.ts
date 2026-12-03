import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedScanner } from "../src/runners/detect.js";
import type { ScannerExec, ScannerName } from "../src/runners/types.js";
import { saveBrief } from "../src/review/brief-store.js";
import { ward } from "../src/ward/ward.js";
import { abortExternalToolDownloads } from "../src/external-tools/manager.js";
import { briefFile, makeBrief } from "./helpers/judgment-brief.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];

function tempHome(): string {
  const h = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
  homes.push(h);
  return h;
}

function repoWithFiles(): TestRepo {
  const r = makeRepo([
    { message: "init", files: { "src/app.js": "const a = 1;\n", "package-lock.json": "{}\n" } },
    { message: "second", files: { "src/app.js": "const a = 2;\n" } },
  ]);
  repos.push(r);
  return r;
}

function wardExec(): ScannerExec {
  return async (binary, args) => {
    const src = args[args.length - 1]!;
    if (binary.includes("gitleaks")) {
      const reportIdx = args.indexOf("--report-path");
      const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
      const json = JSON.stringify([
        { RuleID: "generic-api-key", Description: "test leak", File: path.join(src, "src", "app.js"), StartLine: 1, EndLine: 1 },
      ]);
      if (reportPath) await writeFile(reportPath, json, "utf8");
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
    }
    if (binary.includes("opengrep")) {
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

describe("pending Scanners", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(async () => {
    await abortExternalToolDownloads();
    for (const r of repos.splice(0)) r.cleanup();
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("stores downloading Scanners as pending, then adds their Findings with new ids", async () => {
    const r = repoWithFiles();
    const hadesHome = tempHome();
    const brief = makeBrief(r.dir, [briefFile({ path: "src/app.js" }), briefFile({ path: "package-lock.json" })], {
      target: { kind: "commit", baseSide: r.shas[0]!, newSide: r.shas[1]! },
      input: { target: { kind: "commit", rev: r.shas[1]! } },
    });
    await saveBrief(hadesHome, brief);
    let osvReady = false;
    const resolve = (async (name: ScannerName): Promise<ResolvedScanner> => {
      if (name === "osv" && !osvReady) {
        return {
          scanner: name,
          status: "downloading",
          version: "2.7.1",
          download: { version: "2.7.1", bytes: 10, total: 100, byOtherProcess: false },
        };
      }
      return {
        scanner: name,
        status: "found",
        version: name === "gitleaks" ? "8.28.0" : name === "opengrep" ? "2.1.0" : "2.7.1",
        program: name === "gitleaks" ? "gitleaks" : name === "opengrep" ? "opengrep" : "osv-scanner",
        source: "path",
      };
    }) as never;
    const deps = {
      hadesHome,
      exec: wardExec(),
      resolve,
      env: { ...process.env, HADES_AUTO_INSTALL: "off" },
    };

    const first = await ward(r.dir, { judgmentId: brief.judgmentId }, deps);
    expect(first.mode).toBe("judgment");
    expect(first.pending).toEqual(["osv"]);
    expect(first.scanners.find((s) => s.scanner === "osv")?.status).toBe("downloading");
    expect(first.retry).toEqual({ tool: "ward", input: { repo: r.dir, judgmentId: brief.judgmentId }, afterSeconds: 60 });
    const firstIds = first.findings.map((f) => f.id);
    expect(firstIds.length).toBeGreaterThan(0);

    // The fake download finishes: the next ward with the judgmentId runs only
    // OSV-Scanner and appends its Findings with new ids.
    osvReady = true;
    const second = await ward(r.dir, { judgmentId: brief.judgmentId }, deps);
    expect(second.pending).toEqual([]);
    expect(second.retry).toBeUndefined();
    expect(second.scanners.find((s) => s.scanner === "osv")?.status).toBe("ran");
    expect(second.findingsAdded).toBeGreaterThan(0);
    const kept = second.findings.filter((f) => firstIds.includes(f.id));
    expect(kept.map((f) => f.id).sort()).toEqual([...firstIds].sort());
    for (const f of second.findings) {
      if (!firstIds.includes(f.id)) expect(f.scanner).toBe("osv");
    }
    expect(second.layoutVersion).toBe((first.layoutVersion ?? 1) + 1);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
