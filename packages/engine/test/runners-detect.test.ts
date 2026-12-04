import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScannerBinariesForTests } from "../src/runners/binary.js";
import { detectScanner, resetDetectionCacheForTests } from "../src/runners/detect.js";
import type { ScannerExec } from "../src/runners/types.js";

function fakeExec(result: Partial<Awaited<ReturnType<ScannerExec>>>): ScannerExec {
  return async () => ({
    code: 0,
    timedOut: false,
    aborted: false,
    tooLarge: false,
    stdout: "",
    stderrTail: "",
    durationMs: 1,
    ...result,
  });
}

describe("detectScanner", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
    resetDetectionCacheForTests();
    resetScannerBinariesForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDetectionCacheForTests();
    resetScannerBinariesForTests();
  });

  it("gitleaks version 8.28.0 is found with that version", async () => {
    const exec = fakeExec({ stdout: "gitleaks version 8.28.0" });
    const found = await detectScanner("gitleaks", { exec, env: {} });
    expect(found.status).toBe("found");
    expect(found.version).toBe("8.28.0");
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("ENOENT is notInstalled with the install hint", async () => {
    const exec = fakeExec({ code: null, spawnError: "spawn gitleaks ENOENT" });
    const result = await detectScanner("gitleaks", { exec, env: {} });
    expect(result.status).toBe("notInstalled");
    expect(result.installHint).toContain("gitleaks");
  });

  it("8.18.0 is tooOld", async () => {
    const exec = fakeExec({ stdout: "8.18.0" });
    const result = await detectScanner("gitleaks", { exec, env: {} });
    expect(result.status).toBe("tooOld");
    expect(result.version).toBe("8.18.0");
  });

  it("a relative HADES_GITLEAKS_PATH is failed naming the variable, not its value", async () => {
    const value = ["relative", "tool.exe"].join("/");
    let called = false;
    const exec: ScannerExec = async () => {
      called = true;
      return {
        code: 0, timedOut: false, aborted: false, tooLarge: false,
        stdout: "", stderrTail: "", durationMs: 1,
      };
    };
    const result = await detectScanner("gitleaks", { exec, env: { HADES_GITLEAKS_PATH: value } });
    expect(result.status).toBe("failed");
    expect(result.message).toContain("HADES_GITLEAKS_PATH");
    expect(result.message).not.toContain(value);
    expect(called).toBe(false);
  });
});
