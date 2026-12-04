import fc from "fast-check";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedScanner } from "@hades/engine";
import type { ScannerExec, ScannerName } from "@hades/engine";
import { parsePropertyRuns, parsePropertyTimeoutMs } from "../../engine/test/helpers/property-runs.js";
import { git, makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

// Warding tools through the in-memory client (requirement 24.3.2). 5 runs by
// default, 20 with HADES_PROPERTY_RUNS=20.
const RUNS = { numRuns: parsePropertyRuns(process.env["HADES_PROPERTY_RUNS"]) };
const TIMEOUT = parsePropertyTimeoutMs(process.env["HADES_PROPERTY_TIMEOUT_MS"]);

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randomPart(n: number): string {
  let out = "";
  for (let i = 0; i < n; i++) out += alnum[Math.floor(Math.random() * alnum.length)];
  return out;
}

describe("Warding tools and Secrets", () => {
  it("never show a Secret-file marker, a planted key or a planted exact Secret in a ward, ward_report or submit_omens result, progress message or stderr line", async () => {
    const plan = fc.record({
      marker: fc.integer({ min: 100_000, max: 999_999_999 }).map((n) => `SECRETMARKER${n}ZQ`),
      token: fc.integer({ min: 100_000, max: 999_999_999 }).map((n) => `HADES-EXACT-${n}-TOKEN`),
    });
    await fc.assert(
      fc.asyncProperty(plan, async (p) => {
        // A known-format key, built at run time from parts (never one literal).
        // The marker lives only in the Secret file (never read) and in dropped
        // gitleaks fields; the exact token lives only in the environment.
        const key = `AIza${randomPart(35)}`;
        const r = makeRepo([
          {
            message: "init",
            files: {
              "src/app.js": `const key = "${key}";\n`,
              "package-lock.json": "{}\n",
              ".env": `API_KEY=${p.marker}\n`,
            },
          },
        ]);
        repos.push(r);
        writeFileSync(path.join(r.dir, "src", "app.js"), `const key = "${key}";\n// working edit\n`);
        writeFileSync(path.join(r.dir, ".env"), `API_KEY=${p.marker}\nWORKING=1\n`);
        const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
        homes.push(hadesHome);

        const exec: ScannerExec = async (binary, args) => {
          const src = args[args.length - 1]!;
          if (binary.includes("gitleaks")) {
            const reportIdx = args.indexOf("--report-path");
            const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
            const file = src.endsWith(".env") ? src : path.join(src, "src", "app.js");
            const json = JSON.stringify([
              {
                RuleID: "generic-api-key",
                Description: `leak ${key}`,
                File: file,
                StartLine: 1,
                EndLine: 1,
                Secret: p.marker,
                Match: `const key = "${key}"; // ${p.marker}`,
              },
            ]);
            if (reportPath) await writeFile(reportPath, json, "utf8");
            return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: "", durationMs: 5 };
          }
          const json = JSON.stringify({
            results: [
              {
                check_id: "hades.js.eval-non-literal",
                path: path.join(src, "src", "app.js"),
                start: { line: 1 },
                end: { line: 2 },
                extra: { severity: "ERROR", message: `eval ${p.token}`, lines: `const key = "${key}";`, metadata: { cwe: ["CWE-95"] } },
              },
            ],
            errors: [],
          });
          return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 5 };
        };
        const resolve = (async (name: ScannerName): Promise<ResolvedScanner> => ({
          scanner: name,
          status: "found",
          version: "1.0.0",
          program: name,
          source: "path",
        })) as never;

        const env = { GITHUB_TOKEN: p.token, HADES_AUTO_INSTALL: "off" };
        const { client, close } = await connect({ hadesHome, host: null, llm: null, env, ward: { exec, resolve } });
        const seen: unknown[] = [];
        const progress: string[] = [];
        const stderr: string[] = [];
        const writeSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
          stderr.push(String(chunk));
          return true;
        });
        const call = async (name: string, args: Record<string, unknown>) => {
          const result = await client.callTool({ name, arguments: args }, undefined, {
            onprogress: (x: { message?: unknown }) => {
              if (typeof x.message === "string") progress.push(x.message);
            },
          });
          seen.push(result);
          return result;
        };
        try {
          const judged = await call("judge", { repo: r.dir, target: { kind: "uncommitted" } });
          const judgedData = judged.structuredContent as { judgmentId?: string };
          if (judgedData.judgmentId !== undefined) {
            const warded = await call("ward", { repo: r.dir, judgmentId: judgedData.judgmentId });
            const wardData = warded.structuredContent as { findings?: { id: string }[] };
            const firstId = wardData.findings?.[0]?.id ?? "f1";
            await call("submit_omens", {
              judgmentId: judgedData.judgmentId,
              omens: [
                {
                  file: "src/app.js",
                  lines: [1, 2],
                  severity: "warning",
                  title: "Check the key",
                  explanation: "Why the finding matters.",
                  evidence: [{ kind: "finding", id: firstId }],
                },
              ],
              summary: "Walkthrough.",
            });
          }
          await call("ward", { repo: r.dir });
          await call("ward_report", { repo: r.dir });
        } finally {
          await close();
          writeSpy.mockRestore();
        }
        const text = JSON.stringify(seen);
        for (const secret of [p.marker, key, p.token]) {
          expect(text).not.toContain(secret);
          for (const message of progress) expect(message).not.toContain(secret);
          for (const line of stderr) expect(line).not.toContain(secret);
        }
      }),
      RUNS,
    );
  }, TIMEOUT);
});
