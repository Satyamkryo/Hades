import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ParsedFindings, RawFinding } from "./types.js";

const opengrepResultSchema = z.object({
  check_id: z.string(),
  path: z.string(),
  start: z.object({ line: z.number() }),
  end: z.object({ line: z.number() }),
  extra: z
    .object({
      severity: z.string().optional(),
      message: z.string().optional(),
      lines: z.string().optional(),
      metadata: z
        .object({
          cwe: z.union([z.string(), z.array(z.string())]).optional(),
        })
        .optional(),
    })
    .optional(),
});

const opengrepOutputSchema = z.object({
  results: z.array(z.unknown()).optional(),
  errors: z.array(z.unknown()).optional(),
});

/**
 * Argument builder for Opengrep snapshot scans. The exact list from the
 * spike: `--config <rulePackDir>` is always passed (without it Opengrep
 * never finishes behind the dead proxy). Never `--config auto`, a
 * registry id or a URL.
 */
export function opengrepArgs(rulePackDir: string, output: string, src: string): string[] {
  const jobs = Math.min(4, Math.max(1, os.cpus().length));
  return [
    "scan",
    "--config",
    rulePackDir,
    "--json",
    "--output",
    output,
    "--disable-nosem",
    "--no-git-ignore",
    "--x-ignore-semgrepignore-files",
    "--timeout",
    "10",
    "--max-memory",
    "2000",
    "--max-target-bytes",
    "2000000",
    "--jobs",
    String(jobs),
    "--no-progress-bar",
    "--",
    src,
  ];
}

/**
 * Whether `dir` holds the Hades rule pack: it exists and holds at least
 * one rule file. Checked before starting Opengrep; when false the run
 * gives `failed` ("the Hades rule pack is missing") without spawning it.
 */
export function hasRulePack(dir: string): boolean {
  try {
    for (const folder of [dir, path.join(dir, "javascript")]) {
      if (!existsSync(folder)) continue;
      if (readdirSync(folder).some((f) => f.endsWith(".yaml"))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Exit status for an Opengrep run: 0 is success (findings do not change it). */
export function opengrepExitStatus(code: number | null): "success" | "failed" {
  return code === 0 ? "success" : "failed";
}

export interface ParseOpengrepOpts {
  /** Rule pack ids used to strip Opengrep's config-path prefix. */
  knownRuleIds: readonly string[];
}

/**
 * Parse Opengrep JSON output. `check_id` carries the rule file's path as
 * dots (spike check 3, e.g. `<parts>.hades.js.eval-call`), so it is mapped
 * to the longest known Rule pack id it equals or ends with after a `.`;
 * anything else is dropped and counted. `errors[]` become one warning per
 * error type (message cut to 200).
 */
export function parseOpengrepOutput(
  jsonText: string,
  opts: ParseOpengrepOpts,
): ParsedFindings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    return { findings: [], dropped: 1, warnings: ["opengrep output is not JSON"] };
  }
  const result = opengrepOutputSchema.safeParse(parsed);
  if (!result.success) {
    return { findings: [], dropped: 1, warnings: ["opengrep output did not parse"] };
  }
  const findings: RawFinding[] = [];
  let dropped = 0;
  let invalid = 0;
  let unknownRule = 0;
  for (const record of result.data.results ?? []) {
    const itemResult = opengrepResultSchema.safeParse(record);
    if (!itemResult.success) {
      dropped += 1;
      invalid += 1;
      continue;
    }
    const item = itemResult.data;
    const ruleId = mapCheckId(item.check_id, opts.knownRuleIds);
    if (ruleId === undefined) {
      dropped += 1;
      unknownRule += 1;
      continue;
    }
    findings.push({
      scanner: "opengrep",
      ruleId,
      message: item.extra?.message ?? ruleId,
      file: item.path,
      lines: [item.start.line, item.end.line],
      snippet: item.extra?.lines,
      severity: item.extra?.severity ?? null,
      cwe: toCweList(item.extra?.metadata?.cwe),
    });
  }
  const warnings: string[] = [];
  const byType = new Map<string, number>();
  for (const error of result.data.errors ?? []) {
    const key = opengrepErrorKey(error);
    byType.set(key, (byType.get(key) ?? 0) + 1);
  }
  for (const [key, count] of byType) {
    const suffix = count > 1 ? ` (x${count})` : "";
    warnings.push(`opengrep ${key}${suffix}`.slice(0, 200));
  }
  if (invalid > 0) {
    warnings.push(`${invalid} opengrep result(s) did not parse and were dropped`);
  }
  if (unknownRule > 0) {
    warnings.push(`${unknownRule} opengrep result(s) did not match a known rule and were dropped`);
  }
  return { findings, dropped, warnings };
}

/** Error `type` may be a string or, Semgrep-style, an array whose first string names it. */
function opengrepErrorKey(record: unknown): string {
  if (typeof record === "object" && record !== null) {
    const { type, message } = record as { type?: unknown; message?: unknown };
    if (typeof type === "string" && type !== "") return type;
    if (Array.isArray(type)) {
      const first = type.find((entry): entry is string => typeof entry === "string");
      if (first !== undefined && first !== "") return first;
    }
    if (typeof message === "string" && message !== "") return message;
  }
  return "error";
}

/** Longest known id equal to `checkId` or a `.`-suffix of it. */
export function mapCheckId(
  checkId: string,
  knownRuleIds: readonly string[],
): string | undefined {
  let best: string | undefined;
  for (const id of knownRuleIds) {
    if (checkId === id || checkId.endsWith(`.${id}`)) {
      if (best === undefined || id.length > best.length) best = id;
    }
  }
  return best;
}

function toCweList(cwe: string | string[] | undefined): string[] | undefined {
  if (cwe === undefined) return undefined;
  const values = Array.isArray(cwe) ? cwe : [cwe];
  const ids = values.flatMap((v) => v.match(/CWE-\d+/g) ?? []);
  return ids.length > 0 ? [...new Set(ids)] : undefined;
}
