import { ARCHIVE_STEERING_MARKER } from "../confirm/markers.js";
import { makeSecretRedactor } from "../secrets/redact.js";
import type { ArchiveInputs } from "./inputs.js";

/** The Steering file is at most this many characters (Requirement 9.5). */
export const STEERING_MAX_CHARS = 8000;

export interface SteeringFile {
  content: string;
  /** Patterns left out because a path cannot be glob-escaped (Requirement 9.1). */
  patternsDropped: number;
}

/**
 * Escape one path for `fileMatchPattern`. Backslash-escaping covers every glob
 * character; a path holding a backslash or control character cannot be escaped
 * and is left out.
 */
function escapePattern(file: string): string | null {
  if (/[\\\0-\x1f\x7f]/.test(file)) return null;
  return file.replace(/([*?[\]{}()|+^$@!])/g, "\\$1");
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function severityCounts(theme: { critical: number; warning: number; nitpick: number }): string {
  // Severity words do not pluralize: "2 critical, 3 warning".
  const parts: string[] = [];
  if (theme.critical > 0) parts.push(`${theme.critical} critical`);
  if (theme.warning > 0) parts.push(`${theme.warning} warning`);
  if (theme.nitpick > 0) parts.push(`${theme.nitpick} nitpick`);
  return parts.join(", ");
}

interface CuttableSection {
  entries: string[];
  moreNoun: string;
  cut: number;
}

/**
 * Build the Steering file text of Requirement 9 from the Archive inputs:
 * front matter, Marker, the sections in order, no free text from commits,
 * Omens or Findings, at most 8,000 characters with a "N more" line per cut
 * section, and the Shared redaction helper applied.
 */
export function buildSteeringFile(inputs: ArchiveInputs): SteeringFile {
  // The patterns name the Risky files the file lists, haunted first.
  const patternFiles: string[] = [];
  for (const file of inputs.haunted) {
    if (!patternFiles.includes(file.path)) patternFiles.push(file.path);
  }
  for (const soul of inputs.escaped) {
    for (const file of soul.files) {
      if (!patternFiles.includes(file)) patternFiles.push(file);
    }
  }
  const patterns: string[] = [];
  let patternsDropped = 0;
  for (const file of patternFiles) {
    const escaped = escapePattern(file);
    if (escaped === null) {
      patternsDropped++;
      continue;
    }
    patterns.push(escaped);
  }

  const headLine =
    inputs.head === null
      ? `Built ${inputs.builtAt.replace("T", " ").slice(0, 16)} UTC, HEAD unknown.`
      : `Built ${inputs.builtAt.replace("T", " ").slice(0, 16)} UTC from HEAD ${shortSha(inputs.head)}.`;

  const sections: CuttableSection[] = [
    {
      entries: inputs.haunted.map(
        (f) =>
          `- ${f.path}: score ${f.score}, ${plural(f.fixes, "fix", "fixes")}, ${plural(f.reverts, "revert", "reverts")}${
            f.shas.length > 0 ? ` (${f.shas.map((s) => `${shortSha(s.sha)} ${s.date}`).join(", ")})` : ""
          }`,
      ),
      moreNoun: "haunted files",
      cut: 0,
    },
    {
      entries: inputs.escaped.map(
        (s) => `- ${shortSha(s.sha)} (${s.date}): reverted ${s.files.join(", ")}; Summoning report of ${s.reportDate}`,
      ),
      moreNoun: "escaped souls",
      cut: 0,
    },
    {
      entries: inputs.themes.map((t) => {
        const known = t.judgmentIds.map((j) => j.date).filter((d) => d !== "unknown").sort().reverse();
        const latest = known[0] ?? "unknown";
        return `- ${t.path}: ${severityCounts(t)} in ${plural(t.judgments, "Judgment", "Judgments")} (${t.judgmentIds
          .map((j) => `${j.id} ${j.date}`)
          .join(", ")}), latest ${latest}`;
      }),
      moreNoun: "files with recurring Omens",
      cut: 0,
    },
    {
      entries: inputs.warding.findings.map(
        (f) => `- ${f.scanner} ${f.ruleId}: ${f.file}${f.line !== undefined ? ` line ${f.line}` : ""}`,
      ),
      moreNoun: "open findings",
      cut: 0,
    },
  ];

  const emptyLines = [
    "- No haunted files recorded.",
    "- No escaped souls recorded.",
    "- No recurring Omen themes recorded.",
    "- No open Warding findings recorded.",
  ];

  const gitleaksLine =
    inputs.warding.wardId === null
      ? null
      : `- gitleaks: ${plural(inputs.warding.gitleaksCount, "finding", "findings")}, not listed here. Run ward_report to see ${
          inputs.warding.gitleaksCount === 1 ? "it" : "them"
        }.`;

  const wardingHead =
    inputs.warding.wardId === null
      ? null
      : `report of ${inputs.warding.reportDate ?? "unknown"}, HEAD ${
          inputs.warding.reportHead === null ? "unknown" : shortSha(inputs.warding.reportHead)
        }${
          inputs.warding.reportHead !== inputs.head
            ? `, not the current HEAD ${inputs.head === null ? "unknown" : shortSha(inputs.head)}`
            : ""
        }`;

  const render = (): string => {
    const shown = sections.map((s, i) =>
      s.entries.length - s.cut > 0 ? s.entries.slice(0, s.entries.length - s.cut) : [emptyLines[i]!],
    );
    const more = sections.map((s) => (s.cut > 0 ? [`- and ${s.cut} more ${s.moreNoun}.`] : []));
    const lines = [
      "---",
      "inclusion: fileMatch",
      `fileMatchPattern: ${JSON.stringify(patterns)}`,
      "---",
      ARCHIVE_STEERING_MARKER,
      "# Bug history (Hades Archive)",
      "",
      headLine,
      "",
      "## Most haunted files",
      ...shown[0]!,
      ...more[0]!,
      "",
      "## Escaped souls (the current tests would not catch these bugs if they came back)",
      ...shown[1]!,
      ...more[1]!,
      "",
      "## Recurring Omen themes",
      ...shown[2]!,
      ...more[2]!,
      "",
      `## Open Warding findings${wardingHead === null ? "" : ` (${wardingHead})`}`,
      ...shown[3]!,
      ...more[3]!,
      ...(gitleaksLine === null ? [] : [gitleaksLine]),
      "",
      "Written by Hades on request. Refresh or remove it with Hades. Evidence: git history and the Hades reports under ~/.hades.",
      "",
    ];
    return lines.join("\n");
  };

  // Cut entries from the end of the fullest section, lowest rank first, until it fits.
  for (;;) {
    if (render().length <= STEERING_MAX_CHARS) break;
    let target: CuttableSection | null = null;
    for (const section of sections) {
      if (section.entries.length - section.cut <= 0) continue;
      if (target === null || section.entries.length - section.cut > target.entries.length - target.cut) {
        target = section;
      }
    }
    if (target === null) break;
    target.cut++;
  }

  return { content: makeSecretRedactor().text(render()), patternsDropped };
}
