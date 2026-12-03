import { HadesConfigError } from "../errors.js";
import { canonicalRoot } from "../cache/repo-id.js";
import { defaultHadesHome } from "../home/layout.js";
import { validateRepo } from "../repo/validate.js";
import { reviewGit } from "../review/git-read.js";
import { findNewestWarding, readWarding } from "./report-store.js";
import { UNTRUSTED_NOTICE, capWarnings, nextPageRef, orderForPages } from "./layout.js";
import { CONFIG_FILES_NOTE } from "./plan.js";
import type { WardPage } from "./types.js";
import type { Finding } from "./finding.js";

export interface ReadWardReportInput {
  wardId?: string;
  page?: number;
}

export type ReadWardReportResult =
  | ({ found: true; path: string; ageMs: number; headMatches: boolean } & WardPage)
  | { found: false; warnings: string[] };

/**
 * Read the newest whole-repo Warding report (or one by `wardId`), page `n`.
 * Runs no Scanner and makes no network request; one HEAD read gives
 * `headMatches`. Writes nothing.
 */
export async function readWardReport(
  repo: string,
  input: ReadWardReportInput = {},
  deps: { hadesHome?: string; now?: () => number } = {},
): Promise<ReadWardReportResult> {
  const hadesHome = deps.hadesHome ?? defaultHadesHome();
  const now = (deps.now ?? Date.now)();
  const page = input.page ?? 1;
  if (!Number.isInteger(page) || page < 1) throw new HadesConfigError("page must be a positive integer");

  const validated = await validateRepo(repo);
  const root = validated.repo;
  void canonicalRoot;

  let report: import("./report-store.js").WardReport;
  let path: string;
  let warnings: string[] = [];
  if (input.wardId !== undefined) {
    const found = await readWarding(hadesHome, root, input.wardId);
    if (found.status !== "found") return { found: false, warnings: ["no whole-repo Warding has been recorded for this Repo yet"] };
    report = found.report;
    path = found.path;
  } else {
    const newest = await findNewestWarding(hadesHome, root);
    warnings = newest.warnings;
    if (!newest.found) return { found: false, warnings };
    report = newest.found.report;
    path = newest.found.path;
  }

  const pageCount = Math.max(1, report.layout.length === 0 ? 1 : report.layout.length);
  if (page > pageCount) throw new HadesConfigError(`page ${page} is past page ${pageCount}`);

  // One HEAD read for `headMatches`.
  let currentHead: string | null = null;
  try {
    const out = await reviewGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"], {});
    currentHead = out.stdout.trim() === "" ? null : out.stdout.trim();
  } catch {
    currentHead = null;
  }
  const headMatches = (currentHead ?? null) === (report.head ?? null);
  const createdAt = Date.parse(report.createdAt);
  const ageMs = Number.isFinite(createdAt) ? Math.max(0, now - createdAt) : 0;

  const ordered = orderForPages(report.findings as Finding[], "repo");
  const range = report.layout[page - 1];
  const findings = report.findings.length === 0 ? [] : (range ? ordered.slice(range.from, range.to) : []);
  const byScanner = { gitleaks: 0, opengrep: 0, osv: 0 } as WardPage["totals"]["byScanner"];
  const bySeverity = { gitleaks: {}, opengrep: {}, osv: {} } as WardPage["totals"]["bySeverity"];
  for (const f of report.findings as Finding[]) {
    byScanner[f.scanner] += 1;
    const key = f.severity ?? "null";
    bySeverity[f.scanner][key] = (bySeverity[f.scanner][key] ?? 0) + 1;
  }
  // A saved report can never gain scanners: retry rescans without a wardId,
  // repeating the scanners the stored run requested. A filtered stored run
  // must not retry as a full run of all scanners.
  const requestedScanners = report.scanners
    .filter((s) => s.status !== "notRequested")
    .map((s) => s.scanner);
  const retryInput: Record<string, unknown> =
    requestedScanners.length > 0 && requestedScanners.length < report.scanners.length
      ? { repo: root, scanners: requestedScanners }
      : { repo: root };
  const wardPage: WardPage = {
    mode: "repo",
    wardId: report.wardId,
    head: report.head,
    storedAt: report.createdAt,
    fromStore: true,
    osvMode: report.osvMode,
    scanners: report.scanners,
    counts: report.counts,
    configFilesIgnored: { ...report.configFilesIgnored, note: CONFIG_FILES_NOTE },
    totals: { byScanner, bySeverity },
    page,
    pageCount,
    findings: findings as Finding[],
    nextPage: nextPageRef("repo", "ward_report", root, report.wardId, page, pageCount),
    warnings: capWarnings(report.warnings),
    incomplete: report.incomplete,
    pending: report.pending,
    ...(report.pending.length > 0
      ? { retry: { tool: "ward" as const, input: retryInput, afterSeconds: 60 } }
      : {}),
    layoutVersion: report.layoutVersion,
    untrustedNotice: UNTRUSTED_NOTICE,
  };
  return { found: true, path, ageMs, headMatches, ...wardPage };
}
