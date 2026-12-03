import { z } from "zod";
import type { ParsedFindings, RawFinding } from "./types.js";

const gitleaksRecordSchema = z.object({
  RuleID: z.string(),
  Description: z.string(),
  File: z.string(),
  StartLine: z.number(),
  EndLine: z.number(),
});

const gitleaksReportSchema = z.array(gitleaksRecordSchema);

export interface GitleaksArgsOpts {
  /** JSON report path inside the snapshot output folder. */
  reportPath: string;
  /** Snapshot `empty/` folder for `--gitleaks-ignore-path`. */
  emptyDir: string;
  /**
   * Remaining gitleaks deadline in seconds. Retained for API compatibility;
   * no `--timeout` flag is emitted (it needs gitleaks 8.30+, while the
   * minimum is 8.19.0 where the flag exits 126). The parent runner enforces
   * the deadline by killing the whole process tree.
   */
  timeoutSeconds: number;
}

/**
 * Argument builder for gitleaks directory scans (snapshot and single
 * in-place Secret files). Never `detect` (spike check 4: `detect --source
 * <file>` treats the file as a git repo and starts git on it), never git
 * history, never `--config`, never `--timeout`. `--exit-code 0` makes "leaks
 * found" exit 0, so any non-zero exit is `failed`.
 */
export function gitleaksArgs(target: string, opts: GitleaksArgsOpts): string[] {
  void opts.timeoutSeconds;
  return [
    "dir",
    "--no-banner",
    "--no-color",
    "--log-level",
    "warn",
    "--redact=100",
    "--exit-code",
    "0",
    "--report-format",
    "json",
    "--report-path",
    opts.reportPath,
    "--max-target-megabytes",
    "2",
    "--ignore-gitleaks-allow",
    "--gitleaks-ignore-path",
    opts.emptyDir,
    "--",
    target,
  ];
}

/**
 * Exit status for a gitleaks run. `--exit-code 0` makes "leaks found" exit
 * 0, so any non-zero exit is `failed` (spike: bad argument exits 126).
 */
export function gitleaksExitStatus(code: number | null): "success" | "failed" {
  return code === 0 ? "success" : "failed";
}

export interface ParseGitleaksOpts {
  /** When true (in-place Secret file runs), every Finding gets `secretFile: true`. */
  secretFile?: boolean;
}

/**
 * Parse a gitleaks JSON report. Keeps ONLY rule id, description, file and
 * line range; `Secret`, `Match` and every other value-holding field are
 * never read into a kept object (spike check 3: 8.30.1 has no `Line`
 * field, and Requirement 10.2 drops `Match`/`Secret`), so no Finding
 * carries a `snippet`.
 */
export function parseGitleaksReport(
  jsonText: string,
  opts: ParseGitleaksOpts = {},
): ParsedFindings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    return { findings: [], dropped: 1, warnings: ["gitleaks report is not JSON"] };
  }
  // An empty report may read as an empty string report file; treat "" as no findings.
  if (parsed === "" || parsed === null) {
    return { findings: [], dropped: 0, warnings: [] };
  }
  const result = gitleaksReportSchema.safeParse(parsed);
  if (!result.success) {
    // Count each dropped record when the top level is an array with some bad entries.
    if (Array.isArray(parsed)) {
      const findings: RawFinding[] = [];
      let dropped = 0;
      for (const record of parsed) {
        const one = gitleaksRecordSchema.safeParse(record);
        if (!one.success) {
          dropped += 1;
          continue;
        }
        findings.push(toFinding(one.data, opts));
      }
      const warnings =
        dropped > 0 ? [`${dropped} gitleaks record(s) did not parse and were dropped`] : [];
      return { findings, dropped, warnings };
    }
    return { findings: [], dropped: 1, warnings: ["gitleaks report did not parse"] };
  }
  return {
    findings: result.data.map((record) => toFinding(record, opts)),
    dropped: 0,
    warnings: [],
  };
}

function toFinding(
  record: z.infer<typeof gitleaksRecordSchema>,
  opts: ParseGitleaksOpts,
): RawFinding {
  const finding: RawFinding = {
    scanner: "gitleaks",
    ruleId: record.RuleID,
    message: record.Description,
    file: record.File,
    lines: [record.StartLine, record.EndLine],
    severity: null,
  };
  if (opts.secretFile === true) finding.secretFile = true;
  return finding;
}
