import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { makeSecretFileMatcher } from "../classify/files.js";
import { existingCommits } from "../git/verify-shas.js";
import { runGit } from "../git/exec.js";
import { rankHaunted } from "../haunted/rank-haunted.js";
import { defaultHadesHome, verdictsDir } from "../home/layout.js";
import { validateRepo } from "../repo/validate.js";
import { findNewestReport } from "../report/store.js";
import { isJudgmentId } from "../review/ids.js";
import { verdictSchema } from "../review/verdict-store.js";
import type { StoredOmen } from "../review/omen-schema.js";
import { findNewestWarding } from "../ward/report-store.js";

/** Paths and rule ids are written only when every character is in this set (Requirement 9.4). */
const SAFE_TEXT = /^[A-Za-z0-9 ._\-/]+$/;

/** At most this many verdicts are read (Requirement 9.1.4). */
const MAX_VERDICTS = 50;
/** At most this many entries per Archive section (Requirement 9.1). */
const MAX_ENTRIES = 10;

export interface ArchiveHauntedFile {
  path: string;
  score: number;
  fixes: number;
  reverts: number;
  /** Up to 3 verified fix or revert SHAs with their commit dates. */
  shas: { sha: string; date: string }[];
}

export interface ArchiveEscapedSoul {
  sha: string;
  date: string;
  files: string[];
  /** Date of the Underworld report the soul was read from. */
  reportDate: string;
}

export interface ArchiveOmenTheme {
  path: string;
  critical: number;
  warning: number;
  nitpick: number;
  /** Judgments with accepted Omens on this file. */
  judgments: number;
  /** Up to 3 newest judgment ids with their verdict dates. */
  judgmentIds: { id: string; date: string }[];
}

export interface ArchiveWardingFinding {
  scanner: "opengrep" | "osv";
  ruleId: string;
  file: string;
  /** Start line, omitted when the Finding names no lines (e.g. OSV). */
  line?: number;
}

export interface ArchiveInputs {
  repo: string;
  head: string | null;
  builtAt: string;
  haunted: ArchiveHauntedFile[];
  escaped: ArchiveEscapedSoul[];
  themes: ArchiveOmenTheme[];
  warding: {
    findings: ArchiveWardingFinding[];
    gitleaksCount: number;
    reportDate: string | null;
    reportHead: string | null;
    wardId: string | null;
  };
  inputs: {
    underworldReport?: { name: string; date: string };
    wardingReport?: { wardId: string; date: string };
    verdicts: { judgmentId: string; date: string }[];
  };
  /** Secret files dropped, unsafe paths and rule ids dropped (each counted). */
  droppedSecrets: number;
  droppedUnsafe: number;
  warnings: string[];
}

const underworldSchema = z
  .object({
    repo: z.string(),
    entries: z.array(
      z
        .object({
          sha: z.string(),
          label: z.string(),
          filesReverted: z.array(z.string()),
        })
        .passthrough(),
    ),
  })
  .passthrough();

function toDateOnly(iso: string): string {
  return iso.slice(0, 10);
}

function epochToDateOnly(epoch: string): string {
  return new Date(Number(epoch) * 1000).toISOString().slice(0, 10);
}

/**
 * Date of an Underworld report: the timestamp in its file name, which survives
 * migrate and copy. Only files without a timestamp fall back to the mtime.
 */
function underworldReportDate(name: string, mtimeMs: number): string {
  const stamp = /-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/.exec(name)?.[1];
  if (stamp !== undefined) return stamp.slice(0, 10);
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

/** Commit dates for `shas` in one git call (`log --no-walk`). Empty in, empty out, no call. */
async function readCommitDates(repo: string, shas: string[]): Promise<Map<string, string>> {
  const dates = new Map<string, string>();
  if (shas.length === 0) return dates;
  const out = await runGit(repo, ["log", "--no-walk", "--format=%H %ct", "--end-of-options", ...shas]);
  for (const line of out.stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const [sha, epoch] = trimmed.split(" ");
    if (sha !== undefined && epoch !== undefined && /^[0-9]+$/.test(epoch)) {
      dates.set(sha, epochToDateOnly(epoch));
    }
  }
  return dates;
}

interface ParsedVerdict {
  judgmentId: string;
  createdAt: string;
  omens: StoredOmen[];
}

/** The newest 50 verdicts of the Repo, newest first; invalid files are skipped with a warning. */
async function readNewestVerdicts(
  hadesHome: string,
  repo: string,
): Promise<{ verdicts: ParsedVerdict[]; skippedInvalid: number }> {
  let names: string[];
  try {
    names = await readdir(verdictsDir(hadesHome, repo));
  } catch {
    return { verdicts: [], skippedInvalid: 0 };
  }
  const ids = names
    .filter((n) => n.endsWith(".json") && isJudgmentId(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .sort()
    .reverse()
    .slice(0, MAX_VERDICTS);
  const verdicts: ParsedVerdict[] = [];
  let skippedInvalid = 0;
  for (const id of ids) {
    let text: string;
    try {
      text = await readFile(path.join(verdictsDir(hadesHome, repo), `${id}.json`), "utf8");
    } catch {
      skippedInvalid++;
      continue;
    }
    let parsed: ReturnType<typeof verdictSchema.safeParse>;
    try {
      parsed = verdictSchema.safeParse(JSON.parse(text));
    } catch {
      skippedInvalid++;
      continue;
    }
    if (!parsed.success || parsed.data.judgmentId !== id || parsed.data.repo !== repo) {
      skippedInvalid++;
      continue;
    }
    verdicts.push({ judgmentId: id, createdAt: parsed.data.createdAt, omens: parsed.data.omens });
  }
  return { verdicts, skippedInvalid };
}

/**
 * Read everything the Archive files are built from: haunted files, Escaped
 * souls, recurring Omen themes, open Warding findings, HEAD, and the inputs
 * list (Requirement 9). One `rankHaunted` call, one `existingCommits` call
 * and one git call for all commit dates. Secret files are dropped; unsafe
 * paths and rule ids are dropped and counted (Requirement 9.4, 5.5).
 */
export async function readArchiveInputs(
  repo: string,
  opts: { hadesHome?: string } = {},
): Promise<ArchiveInputs> {
  const hadesHome = opts.hadesHome ?? defaultHadesHome();
  const builtAt = new Date().toISOString();
  const warnings: string[] = [];
  let droppedSecrets = 0;
  let droppedUnsafe = 0;
  const isSecretFile = makeSecretFileMatcher();
  const dropPath = (p: string): boolean => {
    if (isSecretFile(p)) {
      droppedSecrets++;
      return true;
    }
    if (!SAFE_TEXT.test(p)) {
      droppedUnsafe++;
      return true;
    }
    return false;
  };

  const validated = await validateRepo(repo);
  const root = validated.repo;
  const head = validated.baseSha ?? null;

  const hauntedReport = await rankHaunted(root, { top: MAX_ENTRIES }, { hadesHome });

  // Escaped souls from the latest Underworld report, with its date.
  const underworld = await findNewestReport(root, hadesHome, underworldSchema);
  const soulFiles = new Map<string, string[]>();
  let underworldDate: string | null = null;
  let underworldName: string | undefined;
  if (underworld.report !== undefined) {
    underworldName = underworld.report.name;
    underworldDate = underworldReportDate(underworld.report.name, underworld.report.mtimeMs);
    for (const entry of underworld.report.data.entries) {
      if (entry.label !== "escaped") continue;
      const files = soulFiles.get(entry.sha) ?? [];
      for (const file of entry.filesReverted) {
        if (!files.includes(file)) files.push(file);
      }
      soulFiles.set(entry.sha, files);
    }
  }
  warnings.push(...underworld.warnings);

  // Omen themes from the newest 50 verdicts.
  const { verdicts, skippedInvalid } = await readNewestVerdicts(hadesHome, root);
  if (skippedInvalid > 0) warnings.push(`skipped ${skippedInvalid} invalid verdict files`);
  const verdictCreatedAt = new Map<string, string>();
  const themeCounts = new Map<string, { critical: number; warning: number; nitpick: number; judgments: Set<string> }>();
  for (const verdict of verdicts) {
    verdictCreatedAt.set(verdict.judgmentId, verdict.createdAt);
    for (const omen of verdict.omens) {
      if (dropPath(omen.file)) continue;
      let acc = themeCounts.get(omen.file);
      if (acc === undefined) {
        acc = { critical: 0, warning: 0, nitpick: 0, judgments: new Set() };
        themeCounts.set(omen.file, acc);
      }
      acc[omen.severity]++;
      acc.judgments.add(verdict.judgmentId);
    }
  }
  const themes: ArchiveOmenTheme[] = [...themeCounts]
    .filter(([, acc]) => acc.judgments.size >= 2)
    .map(([file, acc]) => {
      const ids = [...acc.judgments]
        .sort(
          (a, b) =>
            (verdictCreatedAt.get(b) ?? "").localeCompare(verdictCreatedAt.get(a) ?? "") || (a < b ? 1 : a > b ? -1 : 0),
        )
        .slice(0, 3);
      return {
        path: file,
        critical: acc.critical,
        warning: acc.warning,
        nitpick: acc.nitpick,
        judgments: acc.judgments.size,
        judgmentIds: ids.map((id) => ({ id, date: toDateOnly(verdictCreatedAt.get(id) ?? "unknown") })),
      };
    })
    .sort(
      (a, b) =>
        b.judgments - a.judgments ||
        b.critical + b.warning + b.nitpick - (a.critical + a.warning + a.nitpick) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )
    .slice(0, MAX_ENTRIES);

  // Every SHA the Archive names is verified in one call, then dated in one git call.
  const hauntedShas = hauntedReport.files.flatMap((f) => [...f.fixShas, ...f.revertShas]);
  const allShas = [...new Set([...hauntedShas, ...soulFiles.keys()])];
  const existing = await existingCommits(root, allShas);
  const dropped = allShas.filter((sha) => !existing.has(sha));
  if (dropped.length > 0) warnings.push(`dropped ${dropped.length} unverified SHAs: ${dropped.join(", ")}`);
  const dates = await readCommitDates(root, allShas.filter((sha) => existing.has(sha)));

  const haunted: ArchiveHauntedFile[] = [];
  for (const file of hauntedReport.files) {
    if (file.score <= 0) continue;
    if (dropPath(file.path)) continue;
    if (haunted.length >= MAX_ENTRIES) break;
    const shas: { sha: string; date: string }[] = [];
    for (const sha of [...file.fixShas, ...file.revertShas]) {
      if (shas.length >= 3) break;
      if (!existing.has(sha)) continue;
      const date = dates.get(sha);
      if (date === undefined) continue;
      shas.push({ sha, date });
    }
    haunted.push({ path: file.path, score: file.score, fixes: file.fixes, reverts: file.reverts, shas });
  }

  const escaped: ArchiveEscapedSoul[] = [];
  if (underworldDate !== null) {
    for (const [sha, files] of soulFiles) {
      if (escaped.length >= MAX_ENTRIES) break;
      if (!existing.has(sha)) continue;
      const date = dates.get(sha);
      if (date === undefined) continue;
      const kept = files.filter((f) => !dropPath(f));
      if (kept.length === 0) continue;
      escaped.push({ sha, date, files: kept, reportDate: underworldDate });
    }
  }

  // Open Warding findings from the newest whole-repo Warding report.
  const wardingFindings: ArchiveWardingFinding[] = [];
  let gitleaksCount = 0;
  let wardingDate: string | null = null;
  let wardingHead: string | null = null;
  let wardId: string | null = null;
  const newestWarding = await findNewestWarding(hadesHome, root);
  warnings.push(...newestWarding.warnings);
  if (newestWarding.found !== undefined) {
    const report = newestWarding.found.report;
    wardId = report.wardId;
    wardingDate = toDateOnly(report.createdAt);
    wardingHead = report.head;
    for (const finding of report.findings) {
      if (finding.scanner === "gitleaks") {
        gitleaksCount++;
        continue;
      }
      if (wardingFindings.length >= MAX_ENTRIES) continue;
      if (finding.secretFile === true || isSecretFile(finding.file)) {
        droppedSecrets++;
        continue;
      }
      if (!SAFE_TEXT.test(finding.ruleId) || !SAFE_TEXT.test(finding.file)) {
        droppedUnsafe++;
        continue;
      }
      wardingFindings.push({
        scanner: finding.scanner,
        ruleId: finding.ruleId,
        file: finding.file,
        ...(finding.lines?.[0] !== undefined ? { line: finding.lines[0] } : {}),
      });
    }
  }

  return {
    repo: root,
    head,
    builtAt,
    haunted,
    escaped,
    themes,
    warding: {
      findings: wardingFindings,
      gitleaksCount,
      reportDate: wardingDate,
      reportHead: wardingHead,
      wardId,
    },
    inputs: {
      ...(underworldName !== undefined && underworldDate !== null
        ? { underworldReport: { name: underworldName, date: underworldDate } }
        : {}),
      ...(wardId !== null && wardingDate !== null ? { wardingReport: { wardId, date: wardingDate } } : {}),
      verdicts: verdicts.map((v) => ({ judgmentId: v.judgmentId, date: toDateOnly(v.createdAt) })),
    },
    droppedSecrets,
    droppedUnsafe,
    warnings,
  };
}
