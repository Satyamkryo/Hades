import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeSecretRedactor } from "../src/secrets/redact.js";
import type { RawFinding } from "../src/runners/types.js";
import { buildFindings } from "../src/ward/finding.js";
import { isInDiff } from "../src/ward/in-diff.js";

function snapFile(srcDir: string, rel: string): string {
  return path.join(srcDir, ...rel.split("/"));
}

describe("finding pipeline", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("maps, redacts, dedupes, orders and numbers mixed Scanner Findings", () => {
    // Key-shaped test values are built at run time from parts (Requirement 24.1).
    const planted = ["planted", "finding", "secret", "9d2c"].join("-") + "Q7".repeat(4);
    const redactor = makeSecretRedactor({}, [planted]);
    const srcDir = path.join(os.tmpdir(), "hades-ward-test-src").replace(/\\/g, "/");
    const repoRoot = path.join(os.tmpdir(), "hades-ward-test-repo").replace(/\\/g, "/");
    const envAbs = path.join(repoRoot, ".env");
    const planPaths = new Set(["src/app.js", "src/util.js", "package-lock.json", ".env"]);
    const secretFiles = new Map([[envAbs, ".env"]]);

    const gitleaks: RawFinding = {
      scanner: "gitleaks",
      ruleId: "github-pat",
      message: `a leak holding ${planted} here`,
      file: snapFile(srcDir, "src/app.js"),
      lines: [2, 2],
      severity: null,
    };
    const raw: RawFinding[] = [
      gitleaks,
      { ...gitleaks },
      {
        scanner: "opengrep",
        ruleId: "hades.js.eval-non-literal",
        message: "eval runs a string as code",
        file: snapFile(srcDir, "src/util.js"),
        lines: [1, 1],
        severity: "ERROR",
        snippet: "eval(userInput)",
        cwe: ["CWE-95"],
      },
      {
        scanner: "osv",
        ruleId: "GHSA-x",
        message: "a known vulnerability in lodash",
        file: snapFile(srcDir, "package-lock.json"),
        lines: null,
        severity: "HIGH",
        package: { name: "lodash", ecosystem: "npm", version: "4.17.20" },
        advisories: ["GHSA-x"],
        fixedVersions: ["4.17.21"],
      },
      {
        scanner: "opengrep",
        ruleId: "hades.js.eval-non-literal",
        message: "outside the snapshot",
        file: path.join(os.tmpdir(), "hades-not-in-snap", "x.js"),
        lines: [1, 1],
        severity: "ERROR",
      },
      {
        scanner: "opengrep",
        ruleId: "hades.js.eval-non-literal",
        message: "not in the plan",
        file: snapFile(srcDir, "src/missing.js"),
        lines: [1, 1],
        severity: "ERROR",
      },
      {
        scanner: "gitleaks",
        ruleId: "generic-api-key",
        message: "a leak in a secret file",
        file: envAbs,
        lines: [1, 1],
        severity: null,
        secretFile: true,
      },
    ];

    const built = buildFindings(raw, { srcDir, secretFiles, planPaths, redactor });
    expect(built.dropped).toBe(2);
    expect(built.warnings).toHaveLength(1);
    expect(built.incomplete).toBe(false);
    expect(built.findings.map((f) => f.id)).toEqual(["f1", "f2", "f3", "f4"]);
    expect(built.findings.map((f) => `${f.scanner}:${f.file}`)).toEqual([
      "gitleaks:.env",
      "gitleaks:src/app.js",
      "opengrep:src/util.js",
      "osv:package-lock.json",
    ]);
    const serialised = JSON.stringify(built.findings);
    expect(serialised).not.toContain(planted);
    for (const finding of built.findings) {
      if (finding.scanner === "gitleaks") {
        expect(finding).not.toHaveProperty("snippet");
        expect(finding.severity).toBeNull();
      }
    }
    expect(built.findings[3]!.lines).toBeNull();
    expect(built.findings[0]!.secretFile).toBe(true);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});

describe("in diff", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is true on an added line and false on an unchanged line outside the hunks", () => {
    const files = [
      {
        path: "src/app.js",
        hunks: [
          {
            lines: [
              { kind: "context", text: "line one", new: 1 },
              { kind: "added", text: "line two", new: 2 },
            ],
          },
        ],
      },
    ];
    expect(isInDiff({ file: "src/app.js", lines: [2, 2] }, files)).toBe(true);
    expect(isInDiff({ file: "src/app.js", lines: [5, 5] }, files)).toBe(false);
    expect(isInDiff({ file: "src/app.js", lines: null }, files)).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
