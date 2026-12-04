import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judge } from "../src/review/judge.js";
import { readLatestVerdict } from "../src/review/report.js";
import { submitOmens } from "../src/review/submit.js";
import type { ScannerExec } from "../src/runners/types.js";
import { ward } from "../src/ward/ward.js";
import { makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const homes: string[] = [];

function tempHome(): string {
  const h = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
  homes.push(h);
  return h;
}

describe("finding evidence ref", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup();
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("accepts an Omen on the Finding's own file and Shown lines and stores the ref with scanner and rule id", async () => {
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\nb\nc\n" } }]);
    repos.push(r);
    const hadesHome = tempHome();
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const judged = await judge(
      r.dir,
      { target: { kind: "uncommitted" } },
      { hadesHome, host: null, llm: null, env: {} },
    );
    if (judged.empty) throw new Error("expected a page");

    const exec: ScannerExec = async (binary, args) => {
      if (binary.includes("opengrep")) {
        const src = args[args.length - 1]!;
        const json = JSON.stringify({
          results: [
            {
              check_id: "hades.js.eval-non-literal",
              path: path.join(src, "calc.js"),
              start: { line: 2 },
              end: { line: 2 },
              extra: { severity: "ERROR", message: "eval use", lines: "b changed", metadata: { cwe: ["CWE-95"] } },
            },
          ],
          errors: [],
        });
        return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
      }
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 1 };
    };
    const detect = (async (name: string) => ({
      scanner: name,
      status: "found" as const,
      version: "2.1.0",
    })) as never;

    const warded = await ward(
      r.dir,
      { judgmentId: judged.judgmentId, scanners: ["opengrep"] },
      { hadesHome, exec, detect, env: { ...process.env, HADES_AUTO_INSTALL: "off" } },
    );
    expect(warded.findings.length).toBeGreaterThan(0);
    const finding = warded.findings[0]!;
    expect(finding.file).toBe("calc.js");

    const result = await submitOmens(
      judged.judgmentId,
      [
        {
          file: "calc.js",
          lines: [2, 2],
          severity: "warning",
          title: "Check this finding",
          explanation: "The scanner flagged this line.",
          quote: "b changed",
          evidence: [{ kind: "finding", id: finding.id }],
        },
      ],
      undefined,
      { hadesHome, env: {} },
    );
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toHaveLength(1);

    const latest = await readLatestVerdict(r.dir, { hadesHome });
    if (!latest.found) throw new Error("expected a verdict");
    const stored = latest.omens[0]!.evidence?.find((e) => e.kind === "finding");
    expect(stored).toMatchObject({ kind: "finding", id: finding.id, scanner: finding.scanner, ruleId: finding.ruleId });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
