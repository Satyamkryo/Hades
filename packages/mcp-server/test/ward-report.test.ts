import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedScanner } from "@hades/engine";
import type { ScannerExec, ScannerName } from "@hades/engine";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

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
    return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "[]", stderrTail: "", durationMs: 5 };
  };
}

function fakeResolve(): never {
  return (async (name: ScannerName): Promise<ResolvedScanner> => ({
    scanner: name,
    status: "found",
    version: "1.0.0",
    program: name,
    source: "path",
  })) as never;
}

describe("ward_report", () => {
  it("returns the same page 1 saved by ward, plus path, ageMs and headMatches", async () => {
    const r = makeRepo([
      { message: "init", files: { "src/app.js": "const a = 1;\n" } },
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
      const warded = await client.callTool({ name: "ward", arguments: { repo: r.dir, scanners: ["opengrep"] } });
      expect(warded.isError).toBeFalsy();
      const wardData = warded.structuredContent as { wardId: string; findings: { id: string }[] };
      expect(wardData.wardId).toBeTruthy();

      const reported = await client.callTool({ name: "ward_report", arguments: { repo: r.dir } });
      expect(reported.isError).toBeFalsy();
      const data = reported.structuredContent as {
        found: boolean;
        path: string;
        ageMs: number;
        headMatches: boolean;
        page: { wardId: string; page: number; findings: { id: string }[] };
      };
      expect(data).toMatchObject({ found: true, headMatches: true });
      expect(typeof data.path).toBe("string");
      expect(typeof data.ageMs).toBe("number");
      expect(data.page).toMatchObject({ wardId: wardData.wardId, page: 1 });
      expect(data.page.findings).toEqual(wardData.findings);
      const text = (reported.content as { text: string }[])[0]!.text;
      expect(text).toContain("Warding report");
    } finally {
      await close();
    }
  });
});
