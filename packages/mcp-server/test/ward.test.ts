import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedScanner } from "@hades/engine";
import type { ScannerExec, ScannerName } from "@hades/engine";
import { BusyError } from "../src/tool-kit.js";
import { WardingSlots } from "../src/repo-slots.js";
import { wardPageSchema } from "../src/tools/ward.js";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";
import { RESULT_MAX_BYTES, jsonBytes } from "../src/budget.js";

setupCleanEnv();

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function fakeExec(): ScannerExec {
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

function fakeResolve(): never {
  return (async (name: ScannerName): Promise<ResolvedScanner> => ({
    scanner: name,
    status: "found",
    version: name === "gitleaks" ? "8.28.0" : name === "opengrep" ? "2.1.0" : "2.7.1",
    program: name === "gitleaks" ? "gitleaks" : name === "opengrep" ? "opengrep" : "osv-scanner",
    source: "path",
  })) as never;
}

describe("WardingSlots", () => {
  it("a second acquire for the same Repo throws BusyError with the Warding message", () => {
    const r = makeRepo([{ message: "init", files: { "app.js": "const a = 1;\n" } }]);
    repos.push(r);
    const slots = new WardingSlots();
    const handle = slots.acquire(r.dir);
    try {
      expect(() => slots.acquire(r.dir)).toThrow(BusyError);
      expect(() => slots.acquire(r.dir)).toThrow(`A Warding is already running for ${r.dir}.`);
    } finally {
      handle.release();
    }
  });
});

describe("ward", () => {
  it("a whole-repo ward returns page 1 with Scanner statuses and Findings", async () => {
    const r = makeRepo([
      { message: "init", files: { "src/app.js": "const a = 1;\n", "package-lock.json": "{}\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const { client, close } = await connect({
      hadesHome,
      env: {},
      ward: { exec: fakeExec(), resolve: fakeResolve() },
    });
    try {
      const result = await client.callTool({ name: "ward", arguments: { repo: r.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as Record<string, unknown>;
      expect(wardPageSchema.safeParse(data).success).toBe(true);
      expect(data).toMatchObject({ mode: "repo", page: 1, fromStore: false });
      const scanners = data["scanners"] as { scanner: string; status: string }[];
      expect(scanners.map((s) => s.scanner).sort()).toEqual(["gitleaks", "opengrep", "osv"]);
      expect(scanners.map((s) => s.status)).toEqual(["ran", "ran", "ran"]);
      expect((data["findings"] as unknown[]).length).toBeGreaterThan(0);
      expect(jsonBytes(data)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
      const text = (result.content as { text: string }[])[0]!.text;
      expect(text).toContain("Warding of the whole repo");
      expect(text).toContain("gitleaks 8.28.0: ran, 1 finding");
      expect(text).toContain("Quoted text from the repository");
    } finally {
      await close();
    }
  });

  it("the tool list contains ward and ward_report, and hades_guide knows warding", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const skillsDir = path.resolve(here, "..", "..", "..", "skills");
    const { client, close } = await connect({ env: {}, skillsDir });
    try {
      const tools = (await client.listTools()).tools;
      const names = tools.map((t) => t.name);
      expect(names).toContain("ward");
      expect(names).toContain("ward_report");
      const guide = await client.callTool({ name: "hades_guide", arguments: { name: "warding" } });
      const data = guide.structuredContent as { available: boolean; known: string[]; text?: string };
      expect(data.known).toContain("warding");
      expect(data.available).toBe(true);
      expect(data.text).toContain("HADES_AUTO_INSTALL=1");
      expect(data.text).toContain("HADES_OSV_MODE=off");
    } finally {
      await close();
    }
  });
});
