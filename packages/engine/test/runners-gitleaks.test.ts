import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitleaksArgs, parseGitleaksReport } from "../src/runners/gitleaks.js";

function fixturePath(name: string): string {
  return path.resolve(import.meta.dirname, "fixtures", "ward", "recorded", name);
}

describe("gitleaks runner", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds a dir scan that never uses detect or history", () => {
    const args = gitleaksArgs("C:\\snap\\src", {
      reportPath: "C:\\snap\\out\\gitleaks-0.json",
      emptyDir: "C:\\snap\\empty",
      timeoutSeconds: 42,
    });
    expect(args[0]).toBe("dir");
    expect(args).toContain("--redact=100");
    expect(args).toContain("--exit-code");
    expect(args).toContain("--report-path");
    expect(args).toContain("--gitleaks-ignore-path");
    expect(args).toContain("--");
    expect(args[args.length - 1]).toBe("C:\\snap\\src");
    expect(args).not.toContain("detect");
    expect(args).not.toContain("--config");
  });

  it("parses the recorded report into five Findings with no snippet and no secret value", () => {
    // Key-shaped values are built at run time from parts (Requirement 24.1).
    const planted = ["planted", "gitleaks", "secret", "7f3a"].join("-") + "X9".repeat(4);
    const snap = path.join(os.tmpdir(), "hades-ward-test-snap").replace(/\\/g, "/");
    const raw = readFileSync(fixturePath("gitleaks-findings.json"), "utf8").split("__HADES_SPIKE_ROOT__").join(snap);
    const records = JSON.parse(raw) as Record<string, unknown>[];
    for (const record of records) {
      record["Secret"] = planted;
      record["Match"] = planted;
    }
    const { findings, dropped, warnings } = parseGitleaksReport(JSON.stringify(records));
    expect(findings).toHaveLength(5);
    expect(dropped).toBe(0);
    expect(warnings).toEqual([]);
    const serialised = JSON.stringify(findings);
    expect(serialised).not.toContain(planted);
    for (const finding of findings) {
      expect(finding.scanner).toBe("gitleaks");
      expect(finding.severity).toBeNull();
      expect(finding).not.toHaveProperty("snippet");
      expect(finding.lines).not.toBeNull();
      expect(finding.file).toContain(snap);
    }
    // In-place Secret files get the same shape plus `secretFile: true`: no snippet on any file.
    const inPlace = parseGitleaksReport(JSON.stringify(records), { secretFile: true });
    expect(inPlace.findings).toHaveLength(5);
    for (const finding of inPlace.findings) {
      expect(finding.secretFile).toBe(true);
      expect(finding).not.toHaveProperty("snippet");
      expect(JSON.stringify(finding)).not.toContain(planted);
    }
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
