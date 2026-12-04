import {
  findBriefById,
  findNewestVerdict,
  findNewestWarding,
  HadesConfigError,
  readLatestReport,
  type WardReport,
} from "@hades/engine";

export interface UnderworldSoul {
  sha: string;
  subject: string;
  files: string[];
  suggestedTest?: string;
}

export interface DashFinding {
  id: string;
  scanner: string;
  severity: string | null;
  title: string;
  path?: string;
  line?: number;
  package?: string;
  version?: string;
  fixedIn?: string[];
}

export type UnderworldData = {
  summoning:
    | { found: false }
    | {
        found: true;
        at: string;
        summoned: number;
        escaped: number;
        buried: number;
        lost: number;
        souls: UnderworldSoul[];
      };
  warding:
    | { found: false }
    | {
        found: true;
        scope: "repo" | "judgment";
        judgmentSha?: string;
        at: string;
        counts: Record<string, number>;
        scanners: { scanner: string; status: string; durationMs?: number }[];
        findings: DashFinding[];
      };
};

function firstLine(message: string): string {
  return message.split("\n")[0]!.slice(0, 300);
}

function toSoul(entry: { sha: string; message: string; filesReverted: string[]; suggestedTest?: { explanation: string; path: string } }): UnderworldSoul {
  const out: UnderworldSoul = {
    sha: entry.sha.slice(0, 7),
    subject: firstLine(entry.message),
    files: entry.filesReverted.slice(0, 20),
  };
  if (entry.suggestedTest !== undefined) {
    const text = entry.suggestedTest.explanation !== "" ? entry.suggestedTest.explanation : entry.suggestedTest.path;
    if (text !== "") out.suggestedTest = text.slice(0, 2000);
  }
  return out;
}

function toFinding(finding: WardReport["findings"][number]): DashFinding {
  const out: DashFinding = {
    id: finding.id,
    scanner: finding.scanner,
    severity: finding.severity,
    title: finding.message.slice(0, 300),
  };
  if (finding.file !== undefined && finding.file !== "") {
    out.path = finding.file.slice(0, 512);
    if (finding.lines !== null && finding.lines !== undefined) out.line = finding.lines[0];
  }
  if (finding.package !== undefined) {
    out.package = `${finding.package.ecosystem}:${finding.package.name}`.slice(0, 300);
    out.version = finding.package.version.slice(0, 100);
    if (finding.fixedVersions !== undefined && finding.fixedVersions.length > 0) {
      out.fixedIn = finding.fixedVersions.slice(0, 5);
    }
  }
  return out;
}

/**
 * The newest Underworld report (never migrating legacy files) and the newer
 * of the newest whole-repo Warding report and the newest verdict's Warding
 * section. Snippets, test output and diff text are never sent.
 */
export async function readUnderworld(
  hadesHome: string,
  _id: string,
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<UnderworldData> {
  void _id;
  void env;
  // Either side may be missing (HadesConfigError: deleted or moved repo).
  // One side failing must not drop the other; other errors still throw.
  let latest: Awaited<ReturnType<typeof readLatestReport>> | undefined;
  try {
    latest = await readLatestReport(root, { hadesHome, migrate: false });
  } catch (error) {
    if (error instanceof HadesConfigError) latest = undefined;
    else throw error;
  }
  let warding: Awaited<ReturnType<typeof findNewestWarding>>;
  try {
    warding = await findNewestWarding(hadesHome, root);
  } catch (error) {
    if (error instanceof HadesConfigError) warding = { warnings: [] };
    else throw error;
  }
  const summoning: UnderworldData["summoning"] = latest === undefined || !latest.found
    ? { found: false }
    : {
        found: true,
        at: latest.savedAt,
        summoned: latest.report.totals.processed,
        escaped: latest.report.totals.escaped,
        buried: latest.report.totals.buried,
        lost: latest.report.totals.lost,
        souls: latest.report.entries.filter((e) => e.label === "escaped").map(toSoul),
      };
  // The Judgment's Warding section: from the brief of the newest verdict's
  // Judgment. The card shows the newer of the two by stored time.
  let briefCard:
    | { at: string; judgmentSha: string; scanners: WardReport["scanners"]; findings: WardReport["findings"] }
    | undefined;
  try {
    const { found } = await findNewestVerdict(hadesHome, root);
    if (found !== undefined) {
      const lookup = await findBriefById(hadesHome, found.verdict.judgmentId);
      if (lookup.status === "found" && lookup.brief.ward !== undefined) {
        const ward = lookup.brief.ward;
        const sha = shortSha(found.verdict.newSide) ?? shortSha(found.verdict.baseSide);
        if (sha !== undefined) {
          briefCard = { at: ward.wardedAt, judgmentSha: sha, scanners: ward.scanners, findings: ward.findings };
        }
      }
    }
  } catch {
    // A missing brief only hides the Judgment's Warding section.
  }
  let ward: UnderworldData["warding"] = { found: false };
  const repoAt = warding.found?.report.createdAt;
  if (briefCard !== undefined && (repoAt === undefined || briefCard.at > repoAt)) {
    ward = {
      found: true,
      scope: "judgment",
      judgmentSha: briefCard.judgmentSha,
      at: briefCard.at,
      counts: severityCounts(briefCard.findings),
      scanners: briefCard.scanners.map((s) => ({
        scanner: s.scanner,
        status: s.status,
        ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
      })),
      findings: briefCard.findings.slice(0, 300).map(toFinding),
    };
  } else if (warding.found !== undefined) {
    const report = warding.found.report;
    ward = {
      found: true,
      scope: "repo",
      at: report.createdAt,
      counts: severityCounts(report.findings),
      scanners: report.scanners.map((s) => ({
        scanner: s.scanner,
        status: s.status,
        ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
      })),
      findings: report.findings.slice(0, 300).map(toFinding),
    };
  }
  return { summoning, warding: ward };
}

function shortSha(sha: string): string | undefined {
  return /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 7) : undefined;
}

function severityCounts(findings: WardReport["findings"]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const finding of findings) {
    const key = finding.severity ?? "unknown";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
