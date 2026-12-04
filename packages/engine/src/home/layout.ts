import { homedir } from "node:os";
import path from "node:path";
import { repoId } from "../cache/repo-id.js";

/** Hades's own folder: `~/.hades`. */
export function defaultHadesHome(): string {
  return path.join(homedir(), ".hades");
}

/** Everything Hades keeps about one repo: `<home>/<repo-id>`. Pure apart from `repoId`. */
export function repoFolder(hadesHome: string, repoRoot: string): string {
  return path.join(hadesHome, repoId(repoRoot));
}

/** The repo's cache database: `<home>/<repo-id>/cache.db`. */
export function cachePath(hadesHome: string, repoRoot: string): string {
  return path.join(repoFolder(hadesHome, repoRoot), "cache.db");
}

/** The repo's saved reports: `<home>/<repo-id>/reports`. */
export function reportsDir(hadesHome: string, repoRoot: string): string {
  return path.join(repoFolder(hadesHome, repoRoot), "reports");
}

/** The repo's history-check files: `<home>/<repo-id>/history`. */
export function historyDir(hadesHome: string, repoRoot: string): string {
  return path.join(repoFolder(hadesHome, repoRoot), "history");
}

/** The repo's Stored briefs: `<home>/<repo-id>/judgments`. */
export function judgmentsDir(hadesHome: string, repoRoot: string): string {
  return path.join(repoFolder(hadesHome, repoRoot), "judgments");
}

/** The repo's Judgment verdicts: `<home>/<repo-id>/verdicts`. */
export function verdictsDir(hadesHome: string, repoRoot: string): string {
  return path.join(repoFolder(hadesHome, repoRoot), "verdicts");
}

/** The repo's Warding reports: `<home>/<repo-id>/wardings`. */
export function wardingsDir(hadesHome: string, repoRoot: string): string {
  return path.join(repoFolder(hadesHome, repoRoot), "wardings");
}

/** The old shared reports folder, `<home>/reports`, still read for reports not yet moved. */
export function legacyReportsDir(hadesHome: string): string {
  return path.join(hadesHome, "reports");
}
