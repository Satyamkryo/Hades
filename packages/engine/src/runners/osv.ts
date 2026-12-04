import { z } from "zod";
import type { OsvMode } from "./types.js";
import type { ParsedFindings, RawFinding } from "./types.js";

const osvGroupSchema = z.object({
  ids: z.array(z.string()),
  aliases: z.array(z.string()).optional(),
  max_severity: z.string().optional(),
});

const osvEventSchema = z.object({ fixed: z.string().optional() });
const osvRangeSchema = z.object({ events: z.array(osvEventSchema) });
const osvAffectedPackageSchema = z.object({ name: z.string().optional(), ecosystem: z.string().optional() });
const osvAffectedSchema = z.object({ package: osvAffectedPackageSchema.optional(), ranges: z.array(osvRangeSchema).optional() });

const osvVulnerabilitySchema = z.object({
  id: z.string(),
  summary: z.string().optional(),
  severity: z.array(z.object({ score: z.string().optional() })).optional(),
  database_specific: z.object({ severity: z.string().optional() }).optional(),
  affected: z.array(osvAffectedSchema).optional(),
});

const osvPackageSchema = z.object({
  package: z.object({
    name: z.string(),
    ecosystem: z.string(),
    version: z.string(),
  }),
  groups: z.array(osvGroupSchema),
  vulnerabilities: z.array(osvVulnerabilitySchema).optional(),
});

const osvResultSchema = z.object({
  source: z.object({ path: z.string() }),
  packages: z.array(osvPackageSchema),
});

const osvOutputSchema = z.object({
  results: z.array(osvResultSchema).optional(),
});

/** Manifest and Lockfile names OSV-Scanner understands for a scan. */
export const OSV_SCAN_FILES = [
  "package-lock.json",
  "package.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "Gemfile.lock",
  "Gemfile",
  "go.mod",
  "go.sum",
  "Cargo.lock",
  "Cargo.toml",
  "composer.lock",
  "requirements.txt",
  "Pipfile.lock",
  "poetry.lock",
  "uv.lock",
  "pom.xml",
  "gradle.lockfile",
  "pubspec.lock",
  "mix.lock",
  "packages.lock.json",
] as const;

/**
 * Argument builder for OSV-Scanner source scans (`online` default,
 * `offline` with the flag). Exit 0 and 1 are success, 128 is
 * `nothingToScan`.
 */
export function osvArgs(src: string, mode: "online" | "offline"): string[] {
  return [
    "scan",
    "source",
    "--recursive",
    "--no-ignore",
    "--format",
    "json",
    ...(mode === "offline" ? ["--offline"] : []),
    "--",
    src,
  ];
}

/** OSV-Scanner mode from `HADES_OSV_MODE` (`online` default, `offline`, `off`). */
export function osvModeFromEnv(env: NodeJS.ProcessEnv = process.env): OsvMode | "invalid" {
  const raw = (env["HADES_OSV_MODE"] ?? "").trim().toLowerCase();
  if (raw === "" || raw === "online") return "online";
  if (raw === "offline") return "offline";
  if (raw === "off") return "off";
  return "invalid";
}

/** Exit status for an OSV-Scanner run: 0/1 success, 128 `nothingToScan`. */
export function osvExitStatus(code: number | null): "success" | "nothingToScan" | "failed" {
  if (code === 0 || code === 1) return "success";
  if (code === 128) return "nothingToScan";
  return "failed";
}

export interface ParseOsvOpts {
  osvMode?: OsvMode;
}

/**
 * Parse OSV-Scanner JSON into one Finding per `(source.path, package,
 * group)`. Advisory ids/aliases are deduplicated (at most 20), severity
 * prefers the group's `database_specific.severity` text, then
 * `CVSS <max_severity>`, else null; the message is the first non-empty
 * group summary, else `<name> <version> has a known vulnerability`;
 * fixed versions are deduplicated (at most 20); `lines` is null.
 */
export function parseOsvOutput(jsonText: string, _opts: ParseOsvOpts = {}): ParsedFindings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    return { findings: [], dropped: 1, warnings: ["osv output is not JSON"] };
  }
  const result = osvOutputSchema.safeParse(parsed);
  if (!result.success) {
    // Per-package fallback: retain valid findings when a sibling has an
    // invalid type (e.g. numeric `version`); count each rejected record.
    if (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { results?: unknown }).results)) {
      const findings: RawFinding[] = [];
      let dropped = 0;
      for (const entryRaw of (parsed as { results: unknown[] }).results) {
        const rec = entryRaw as { source?: unknown; packages?: unknown };
        const sourcePath =
          typeof rec === "object" && rec !== null && typeof rec.source === "object" && rec.source !== null
            ? (rec.source as { path?: unknown }).path
            : undefined;
        if (typeof sourcePath !== "string" || !Array.isArray(rec.packages)) {
          dropped += 1;
          continue;
        }
        for (const pkgRaw of rec.packages) {
          const pkgResult = osvPackageSchema.safeParse(pkgRaw);
          if (!pkgResult.success) {
            dropped += 1;
            continue;
          }
          dropped += appendOsvPackage(findings, sourcePath, pkgResult.data);
        }
      }
      const warnings = dropped > 0 ? [`${dropped} osv record(s) did not parse and were dropped`] : [];
      return { findings, dropped, warnings };
    }
    return { findings: [], dropped: 1, warnings: ["osv output did not parse"] };
  }
  const findings: RawFinding[] = [];
  let dropped = 0;
  for (const entry of result.data.results ?? []) {
    for (const pkg of entry.packages) {
      dropped += appendOsvPackage(findings, entry.source.path, pkg);
    }
  }
  return { findings, dropped, warnings: [] };
}

function appendOsvPackage(
  findings: RawFinding[],
  sourcePath: string,
  pkg: z.infer<typeof osvPackageSchema>,
): number {
  let dropped = 0;
  const byId = new Map<string, z.infer<typeof osvVulnerabilitySchema>>();
  for (const vuln of pkg.vulnerabilities ?? []) byId.set(vuln.id, vuln);
  for (const group of pkg.groups) {
    const ruleId = group.ids[0];
    if (ruleId === undefined) {
      dropped += 1;
      continue;
    }
    const groupIds = new Set([...group.ids, ...(group.aliases ?? [])]);
    const groupVulns = [...groupIds]
      .map((id) => byId.get(id))
      .filter((v): v is NonNullable<typeof v> => v !== undefined);
    const advisories = [...new Set([...group.ids, ...(group.aliases ?? [])])].slice(0, 20);
    findings.push({
      scanner: "osv",
      ruleId,
      message: firstSummary(groupVulns) ?? `${pkg.package.name} ${pkg.package.version} has a known vulnerability`,
      file: sourcePath,
      lines: null,
      severity: groupSeverity(group, groupVulns),
      package: {
        name: pkg.package.name,
        ecosystem: pkg.package.ecosystem,
        version: pkg.package.version,
      },
      advisories,
      fixedVersions: fixedVersions(groupVulns, pkg.package.name, pkg.package.ecosystem),
    });
  }
  return dropped;
}

function firstSummary(
  vulns: z.infer<typeof osvVulnerabilitySchema>[],
): string | undefined {
  for (const vuln of vulns) {
    if (vuln.summary !== undefined && vuln.summary.trim() !== "") return vuln.summary;
  }
  return undefined;
}

function groupSeverity(
  group: z.infer<typeof osvGroupSchema>,
  vulns: z.infer<typeof osvVulnerabilitySchema>[],
): string | null {
  for (const vuln of vulns) {
    const text = vuln.database_specific?.severity;
    if (text !== undefined && text.trim() !== "") return text;
  }
  if (group.max_severity !== undefined && group.max_severity.trim() !== "") {
    return `CVSS ${group.max_severity}`;
  }
  return null;
}

function fixedVersions(
  vulns: z.infer<typeof osvVulnerabilitySchema>[],
  pkgName: string,
  pkgEcosystem: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const vuln of vulns) {
    for (const affected of vuln.affected ?? []) {
      const affectedName = affected.package?.name;
      const affectedEcosystem = affected.package?.ecosystem;
      if (affectedName !== undefined && affectedName !== pkgName) continue;
      if (
        affectedName !== undefined &&
        affectedEcosystem !== undefined &&
        affectedEcosystem !== pkgEcosystem
      )
        continue;
      for (const range of affected.ranges ?? []) {
        for (const event of range.events ?? []) {
          if (event.fixed !== undefined && !seen.has(event.fixed)) {
            seen.add(event.fixed);
            out.push(event.fixed);
            if (out.length >= 20) return out;
          }
        }
      }
    }
  }
  return out;
}
