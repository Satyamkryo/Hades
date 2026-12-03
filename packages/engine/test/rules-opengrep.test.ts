import { execFile } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rulePackDir } from "../src/runners/rule-pack.js";

function runOpengrepTest(packDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "opengrep",
      ["scan", "--test", packDir],
      { timeout: 120_000, windowsHide: true },
      (error, stdout, stderr) => {
        const err = error as (Error & { code?: number | string }) | null;
        let code: number | null = 0;
        if (err) {
          code = typeof err.code === "number" ? err.code : 1;
        }
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

describe("rule pack opengrep tests", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opengrep scan --test passes for every rule, or skips when Opengrep is missing", async () => {
    const probed: { missing: boolean } = { missing: false };
    await new Promise<void>((done) => {
      const child = execFile(
        "opengrep",
        ["--version"],
        { timeout: 10_000, windowsHide: true },
        (error) => {
          const msg = error ? String((error as Error).message) : "";
          if (error && /ENOENT/i.test(msg)) probed.missing = true;
          done();
        },
      );
      child.on("error", () => {
        probed.missing = true;
        done();
      });
    });
    if (probed.missing) {
      console.log("skipping rules-opengrep.test.ts: opengrep is not installed");
      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
      return;
    }
    const result = await runOpengrepTest(rulePackDir());
    if (result.code !== 0 && /ENOENT|not recognized|not found/i.test(`${result.stdout} ${result.stderr}`)) {
      console.log("skipping rules-opengrep.test.ts: opengrep is not installed");
      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
      return;
    }
    expect({ code: result.code, stderrTail: result.stderr.slice(-2000) }).toEqual({
      code: 0,
      stderrTail: result.stderr.slice(-2000),
    });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
