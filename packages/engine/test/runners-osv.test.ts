import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OSV_SCAN_FILES, osvArgs, parseOsvOutput } from "../src/runners/osv.js";

describe("osv runner", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds online and offline source scans", () => {
    expect(osvArgs("C:\\snap\\src", "online")).toEqual([
      "scan",
      "source",
      "--recursive",
      "--no-ignore",
      "--format",
      "json",
      "--",
      "C:\\snap\\src",
    ]);
    expect(osvArgs("C:\\snap\\src", "offline")).toContain("--offline");
    expect(OSV_SCAN_FILES).toContain("package-lock.json");
  });

  it("parses the recorded output into one Finding per group", () => {
    const snap = path.join(os.tmpdir(), "hades-ward-test-snap").replace(/\\/g, "/");
    const raw = readFileSync(
      path.resolve(import.meta.dirname, "fixtures", "ward", "recorded", "osv-findings.json"),
      "utf8",
    ).split("__HADES_SPIKE_ROOT__").join(snap);
    const { findings, dropped, warnings } = parseOsvOutput(raw);
    expect(warnings).toEqual([]);
    expect(dropped).toBe(0);
    expect(findings).toHaveLength(4);
    for (const finding of findings) {
      expect(finding.scanner).toBe("osv");
      expect(finding.lines).toBeNull();
      expect(finding.package?.name).toBe("lodash");
      expect(finding.package?.version).toBe("4.17.20");
      expect(finding.advisories!.length).toBeGreaterThan(0);
      expect(finding.fixedVersions!.length).toBeGreaterThan(0);
      expect(finding.message.length).toBeGreaterThan(0);
    }
    const ruleIds = findings.map((f) => f.ruleId).sort();
    expect(ruleIds).toEqual(
      ["GHSA-29mw-wpgm-hmr9", "GHSA-35jh-r3h4-6jhm", "GHSA-r5fr-rjxr-66jc", "GHSA-xxjr-mmjv-4gpg"].sort(),
    );
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
