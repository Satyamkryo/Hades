import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ResolvedScanner, ScannerExec, ScannerName } from "@hades/engine";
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
    if (binary.includes("gitleaks")) {
      const reportIdx = args.indexOf("--report-path");
      const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
      if (reportPath) await writeFile(reportPath, "[]", "utf8");
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
    }
    if (binary.includes("opengrep")) {
      const src = args[args.length - 1]!;
      const results = Array.from({ length: 300 }, (_, i) => ({
        check_id: "hades.js.eval-non-literal",
        path: path.join(src, "src", "app.js"),
        start: { line: i + 1 },
        end: { line: i + 1 },
        extra: {
          severity: "ERROR",
          message: `finding ${i} ${"x".repeat(800)}`,
          lines: `eval(x${i})`,
          metadata: { cwe: ["CWE-95"] },
        },
      }));
      const json = JSON.stringify({ results, errors: [] });
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
    }
    const json = JSON.stringify({ results: [], errors: [] });
    return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
  };
}

function fakeResolve(): never {
  return (async (name: ScannerName): Promise<ResolvedScanner> => ({
    scanner: name,
    status: "found",
    version: "9.9.9",
    program: name,
    source: "path",
  })) as never;
}

type ToolResult = {
  isError?: boolean;
  content: unknown;
  structuredContent?: unknown;
};

function assertTextOnly(result: ToolResult): { block1: string; parsed: Record<string, unknown> } {
  // Read ONLY the text content: a text-only host never sees structuredContent.
  const blocks = result.content as Array<{ type: string; text: string }>;
  expect(blocks).toHaveLength(2);
  expect(blocks[0]!.type).toBe("text");
  expect(blocks[1]!.type).toBe("text");
  expect(blocks[1]!.text.startsWith("Full result as JSON")).toBe(true);
  const newline = blocks[1]!.text.indexOf("\n");
  expect(newline).toBeGreaterThan(0);
  const parsed = JSON.parse(blocks[1]!.text.slice(newline + 1)) as Record<string, unknown>;
  expect(parsed).toEqual(result.structuredContent);
  return { block1: blocks[0]!.text, parsed };
}

describe("text-only host", () => {
  it("recovers full results from text content alone", async () => {
    const r = makeRepo([
      { message: "init", files: { "src/app.js": "const a = 1;\n", "calc.js": "a\nb\nc\n" } },
      { message: "fix crash", files: { "src/app.js": "const a = 2;\n" } },
    ]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const { client, close } = await connect({
      hadesHome,
      host: null,
      llm: null,
      env: {},
      ward: { exec: fakeExec(), resolve: fakeResolve() },
    });
    try {
      const judged = (await client.callTool({
        name: "judge",
        arguments: { repo: r.dir, target: { kind: "uncommitted" } },
      })) as unknown as ToolResult;
      expect(judged.isError).toBeFalsy();
      const judgeBlocks = assertTextOnly(judged);
      const judgeData = judgeBlocks.parsed as { judgmentId: unknown; files: unknown };
      expect(typeof judgeData.judgmentId).toBe("string");
      expect((judgeData.judgmentId as string).length).toBeGreaterThan(0);
      expect(Array.isArray(judgeData.files)).toBe(true);
      expect((judgeData.files as unknown[]).length).toBeGreaterThan(0);

      const submitted = (await client.callTool({
        name: "submit_omens",
        arguments: {
          judgmentId: judgeData.judgmentId,
          omens: [
            { file: "calc.js", lines: [2, 2], severity: "warning", title: "Check b", explanation: "Why.", quote: "b changed" },
          ],
        },
      })) as unknown as ToolResult;
      expect(submitted.isError).toBeFalsy();
      assertTextOnly(submitted);

      const warded = (await client.callTool({ name: "ward", arguments: { repo: r.dir } })) as unknown as ToolResult;
      expect(warded.isError).toBeFalsy();
      const wardBlocks = assertTextOnly(warded);
      const wardData = wardBlocks.parsed as { page: unknown; pageCount: unknown; wardId: unknown };
      expect(wardData.page).toBe(1);
      expect(typeof wardData.pageCount).toBe("number");
      expect((wardData.pageCount as number)).toBeGreaterThan(1);
      expect(typeof wardData.wardId).toBe("string");
      expect(wardBlocks.block1.startsWith("Next:")).toBe(true);
      expect(wardBlocks.block1).toContain(wardData.wardId as string);

      const summoned = (await client.callTool({ name: "summon", arguments: { repo: r.dir } })) as unknown as ToolResult;
      expect(summoned.isError).toBeFalsy();
      assertTextOnly(summoned);
    } finally {
      await close();
    }
  });
});
