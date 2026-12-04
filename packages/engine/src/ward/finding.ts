import path from "node:path";
import { z } from "zod";
import { canonicalForComparison, isInside } from "../home/inside.js";
import type { SecretRedactor } from "../secrets/redact.js";
import type { RawFinding, ScannerName } from "../runners/types.js";
import { findingId } from "./ids.js";

/** At most this many Findings are kept per Warding, in order. */
export const MAX_FINDINGS = 5000;

const packageSchema = z
  .object({
    name: z.string(),
    ecosystem: z.string(),
    version: z.string(),
  })
  .strict();

export const findingSchema = z
  .object({
    id: z.string().regex(/^f[1-9][0-9]{0,3}$/),
    scanner: z.enum(["gitleaks", "opengrep", "osv"]),
    ruleId: z.string().max(200),
    severity: z.string().max(40).nullable(),
    file: z.string().min(1),
    lines: z.tuple([z.number(), z.number()]).nullable(),
    message: z.string().max(1000),
    snippet: z.string().max(500).optional(),
    cwe: z.array(z.string()).max(5).optional(),
    package: packageSchema.optional(),
    advisories: z.array(z.string()).max(20).optional(),
    fixedVersions: z.array(z.string()).max(20).optional(),
    secretFile: z.literal(true).optional(),
    inDiff: z.boolean().optional(),
  })
  .strict();

export type Finding = z.infer<typeof findingSchema>;

export interface BuildFindingsOpts {
  /** Scan snapshot `src/` folder: snapshot Findings must resolve inside it. */
  srcDir: string;
  /**
   * Absolute Repo paths of in-place Secret files to repo-relative paths.
   * An in-place Finding's path must equal one of these keys.
   */
  secretFiles: Map<string, string>;
  /** Scanned repo-relative paths (`/` separators). */
  planPaths: Set<string>;
  redactor: SecretRedactor;
}

export interface BuiltFindings {
  findings: Finding[];
  dropped: number;
  warnings: string[];
  incomplete: boolean;
}

/**
 * The Finding pipeline, in the design's order: map the path back, redact
 * then cap, dedupe, order, cap at 5,000, number `f1…`.
 */
export function buildFindings(raw: RawFinding[], opts: BuildFindingsOpts): BuiltFindings {
  const mapped: Omit<Finding, "id" | "inDiff">[] = [];
  let dropped = 0;
  for (const item of raw) {
    const file = mapPathBack(item, opts);
    if (file === undefined) {
      dropped += 1;
      continue;
    }
    mapped.push(redactAndCap(item, file, opts.redactor));
  }
  const warnings: string[] = [];
  if (dropped > 0) {
    warnings.push(
      `${dropped} scanner finding(s) did not map to a scanned file and were dropped`,
    );
  }
  const deduped = dedupe(mapped);
  const ordered = orderFindings(deduped);
  let incomplete = false;
  let kept = ordered;
  if (ordered.length > MAX_FINDINGS) {
    kept = ordered.slice(0, MAX_FINDINGS);
    const rest = ordered.length - MAX_FINDINGS;
    dropped += rest;
    incomplete = true;
    warnings.push(`${rest} findings past the 5,000 cap were dropped`);
  }
  const findings = kept.map((finding, index) => ({ ...finding, id: findingId(index + 1) }));
  return { findings, dropped, warnings, incomplete };
}

function toRepoRelative(abs: string, base: string): string {
  return path.relative(base, abs).split(path.sep).join("/");
}

/** Repo-relative path for a raw Finding, or `undefined` when it maps nowhere. */
function mapPathBack(item: RawFinding, opts: BuildFindingsOpts): string | undefined {
  const given = path.isAbsolute(item.file) ? item.file : path.join(opts.srcDir, item.file);
  if (isInside(canonicalForComparison(opts.srcDir), canonicalForComparison(given))) {
    const rel = toRepoRelative(path.resolve(given), path.resolve(opts.srcDir));
    if (rel !== "" && opts.planPaths.has(rel)) return rel;
    return undefined;
  }
  // In-place Secret file runs: the path must equal the Secret file's path in the Repo.
  for (const [abs, rel] of opts.secretFiles) {
    if (canonicalForComparison(abs) === canonicalForComparison(given)) {
      if (opts.planPaths.has(rel)) return rel;
      return undefined;
    }
  }
  return undefined;
}

function cut(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function redactAndCap(
  item: RawFinding,
  file: string,
  redactor: SecretRedactor,
): Omit<Finding, "id" | "inDiff"> {
  const redactList = (values: readonly string[] | undefined, max: number): string[] | undefined => {
    if (values === undefined) return undefined;
    return values.map((v) => cut(redactor.text(v), 1000)).slice(0, max);
  };
  const pkg = item.package
    ? {
        name: cut(redactor.text(item.package.name), 1000),
        ecosystem: cut(redactor.text(item.package.ecosystem), 1000),
        version: cut(redactor.text(item.package.version), 1000),
      }
    : undefined;
  const finding: Omit<Finding, "id" | "inDiff"> = {
    scanner: item.scanner,
    ruleId: cut(redactor.text(item.ruleId), 200),
    severity: item.severity === null ? null : cut(redactor.text(item.severity), 40),
    file,
    lines: item.lines,
    message: cut(redactor.text(item.message), 1000),
    ...(item.snippet !== undefined && !item.secretFile
      ? { snippet: cut(redactor.text(item.snippet), 500) }
      : {}),
    ...(item.cwe !== undefined ? { cwe: redactList(item.cwe, 5) } : {}),
    ...(pkg !== undefined ? { package: pkg } : {}),
    ...(item.advisories !== undefined ? { advisories: redactList(item.advisories, 20) } : {}),
    ...(item.fixedVersions !== undefined ? { fixedVersions: redactList(item.fixedVersions, 20) } : {}),
    ...(item.secretFile === true ? { secretFile: true as const } : {}),
  };
  return finding;
}

function dedupeKey(finding: Omit<Finding, "id" | "inDiff">): string {
  const lines = finding.lines === null ? "null" : `${finding.lines[0]}-${finding.lines[1]}`;
  const pkg =
    finding.package !== undefined ? `${finding.package.name}@${finding.package.version}` : "";
  return `${finding.scanner}|${finding.ruleId}|${finding.file}|${lines}|${finding.message}|${pkg}`;
}

/** The dedupe key of a stored Finding (id and `inDiff` play no part). */
export function findingDedupeKey(finding: Finding): string {
  const { id: _id, inDiff: _inDiff, ...rest } = finding;
  return dedupeKey(rest);
}

function dedupe(findings: Omit<Finding, "id" | "inDiff">[]): Omit<Finding, "id" | "inDiff">[] {
  const seen = new Set<string>();
  const out: Omit<Finding, "id" | "inDiff">[] = [];
  for (const finding of findings) {
    const key = dedupeKey(finding);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out;
}

const SCANNER_ORDER: Record<ScannerName, number> = { gitleaks: 0, opengrep: 1, osv: 2 };

function severityRank(scanner: ScannerName, severity: string | null): [number, number] {
  if (scanner === "gitleaks") return [0, 0];
  const upper = (severity ?? "").toUpperCase();
  if (scanner === "opengrep") {
    if (upper === "CRITICAL") return [0, 0];
    if (upper === "ERROR" || upper === "HIGH") return [1, 0];
    if (upper === "WARNING" || upper === "MEDIUM") return [2, 0];
    if (upper === "INFO" || upper === "LOW") return [3, 0];
    return [4, 0];
  }
  if (upper === "CRITICAL") return [0, 0];
  if (upper === "HIGH") return [1, 0];
  if (upper === "MODERATE" || upper === "MEDIUM") return [2, 0];
  if (upper === "LOW") return [3, 0];
  const cvss = /^CVSS (\d+(?:\.\d+)?)$/.exec(upper);
  if (cvss !== null) return [4, -Number.parseFloat(cvss[1]!)];
  if (severity === null) return [5, 0];
  return [6, 0];
}

function orderFindings(
  findings: Omit<Finding, "id" | "inDiff">[],
): Omit<Finding, "id" | "inDiff">[] {
  return [...findings].sort((a, b) => {
    const scanner = SCANNER_ORDER[a.scanner] - SCANNER_ORDER[b.scanner];
    if (scanner !== 0) return scanner;
    const [aRank, aSub] = severityRank(a.scanner, a.severity);
    const [bRank, bSub] = severityRank(b.scanner, b.severity);
    if (aRank !== bRank) return aRank - bRank;
    if (aSub !== bSub) return aSub - bSub;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    const aLine = a.lines === null ? null : a.lines[0];
    const bLine = b.lines === null ? null : b.lines[0];
    if (aLine !== bLine) {
      if (aLine === null || aLine === undefined) return 1;
      if (bLine === null || bLine === undefined) return -1;
      return aLine - bLine;
    }
    return a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0;
  });
}
