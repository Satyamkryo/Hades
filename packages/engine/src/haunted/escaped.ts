import { z } from "zod";
import { defaultHadesHome } from "../home/layout.js";
import { findNewestReport } from "../report/store.js";

/**
 * Minimal summoning-report shape for escaped souls. Everything else in the
 * report is ignored (passthrough), so future report fields never break this.
 */
const escapedReportSchema = z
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

export interface EscapedSoulsResult {
  /** Escaped SHAs per file path, from the newest matching report. */
  byFile: Map<string, string[]>;
  /** File name (not path) of the summoning report used, if any. */
  report?: string;
  warnings: string[];
}

/**
 * Read escaped souls from the newest matching summoning report in
 * `<hadesHome>/<repo-id>/reports/` (and the legacy `<hadesHome>/reports/`). It never
 * changes a report's bytes or mtime; the only file operations are the legacy moves
 * in `migrateLegacyReports`.
 */
export async function readEscapedSouls(
  repoRoot: string,
  hadesHome: string = defaultHadesHome(),
): Promise<EscapedSoulsResult> {
  const { report, warnings } = await findNewestReport(repoRoot, hadesHome, escapedReportSchema);
  const byFile = new Map<string, string[]>();
  if (report === undefined) {
    return { byFile, warnings };
  }
  for (const entry of report.data.entries) {
    if (entry.label !== "escaped") {
      continue;
    }
    for (const file of entry.filesReverted) {
      const list = byFile.get(file);
      if (list === undefined) {
        byFile.set(file, [entry.sha]);
      } else if (!list.includes(entry.sha)) {
        list.push(entry.sha);
      }
    }
  }
  return { byFile, report: report.name, warnings };
}
