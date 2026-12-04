import { realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { canonicalRoot } from "../cache/repo-id.js";
import { isInside } from "../home/inside.js";
import { defaultHadesHome, legacyReportsDir, reportsDir as repoReportsDir } from "../home/layout.js";
import { migrateLegacyReports } from "../home/migrate.js";
import { existingCommits } from "../git/verify-shas.js";
import { validateRepo } from "../repo/validate.js";
import { makeSecretRedactor } from "../secrets/redact.js";
import { redactUnderworldReport } from "./redact-report.js";
import type { CommitNote, SummonEntry, SummonLabel, UnderworldReport, UnguardedFix } from "./types.js";

function canonicalExistingPath(value: string): string {
  const absolute = path.resolve(value);
  const missing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const resolved = realpathSync.native(current);
      current = resolved;
      for (let i = missing.length - 1; i >= 0; i--) {
        current = path.join(current, missing[i]!);
      }
      return path.resolve(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Build `<hadesHome>/<repo-id>/reports/<name>-<short sha>-<timestamp>.json`.
 * `hadesHome` is the Hades home folder itself (`~/.hades`).
 * Throws if the resulting path would be inside the target repo.
 */
export function reportPath(
  repo: string,
  baseSha: string,
  now: Date = new Date(),
  hadesHome: string = defaultHadesHome(),
): string {
  const name = path.basename(repo).replace(/[^A-Za-z0-9._-]/g, "_") || "repo";
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const file = path.resolve(repoReportsDir(hadesHome, repo), `${name}-${baseSha.slice(0, 7) || "empty"}-${stamp}.json`);
  if (isInside(canonicalExistingPath(repo), canonicalExistingPath(file))) {
    throw new Error(`Refusing to write the report inside the target repo: ${file}`);
  }
  return file;
}

/**
 * Save a full report atomically: write to a temp file in the same directory,
 * then rename, so a reader never sees a partial file. Returns the report path.
 * `hadesHome` is the Hades home folder itself (`~/.hades`); the report is
 * written to `<hadesHome>/<repo-id>/reports/`.
 */
export async function saveReport(
  report: UnderworldReport,
  opts: { hadesHome?: string; now?: Date } = {},
): Promise<string> {
  const hadesHome = opts.hadesHome ?? defaultHadesHome();
  const file = reportPath(report.repo, report.baseSha, opts.now ?? new Date(), hadesHome);
  await mkdir(path.dirname(file), { recursive: true });
  // A random suffix per save keeps concurrent saves in one process from sharing a temp file;
  // flag "wx" creates it exclusively, in the destination directory so the rename is atomic.
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmp, JSON.stringify(report, null, 2), { encoding: "utf8", flag: "wx" });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  return file;
}

/** Normalise a repo path the same way as `repoId` (no throw for missing paths). */
function safeCanonical(value: string): string {
  try {
    return canonicalRoot(value);
  } catch {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}

export interface NewestReport<T> {
  /** File name (not path) of the report. */
  name: string;
  path: string;
  mtimeMs: number;
  data: T;
}

/** True when both files can be read and hold the same bytes. */
async function sameBytes(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([readFile(a), readFile(b)]);
    return x.equals(y);
  } catch {
    return false;
  }
}

/**
 * Find the newest summoning report for a repo in `<hadesHome>/<repo-id>/reports/` and
 * in the old shared folder `<hadesHome>/reports/` (on a name in both folders the Repo folder
 * copy always wins; a legacy copy with different bytes is skipped with one warning). Legacy reports for this repo are moved first by `migrateLegacyReports`, unless
 * `migrate` is false (the dashboard's read-only views never move files).
 * Never changes a report's bytes or mtime; the only file operations are the legacy moves
 * in `migrateLegacyReports`.
 *
 * - Newest 50 `*.json` files by mtime are considered.
 * - Reports whose `repo` does not normalise to `repoRoot` are ignored.
 * - Unreadable or invalid reports are skipped with one warning each.
 */
export async function findNewestReport<T extends { repo: string }>(
  repoRoot: string,
  hadesHome: string,
  schema: z.ZodType<T>,
  opts: { migrate?: boolean } = {},
): Promise<{ report?: NewestReport<T>; warnings: string[] }> {
  const warnings: string[] = opts.migrate === false ? [] : [...(await migrateLegacyReports(hadesHome, repoRoot))];
  const folders: string[] = [];
  try {
    folders.push(repoReportsDir(hadesHome, repoRoot));
  } catch {
    // The repo path does not exist, so it has no Repo folder.
  }
  folders.push(legacyReportsDir(hadesHome));
  const withMtime: { name: string; mtimeMs: number; dir: string }[] = [];
  // Name → folder of the copy already listed (the Repo folder comes first).
  const seen = new Map<string, string>();
  for (const [index, dir] of folders.entries()) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      // No folder yet: no reports, no warning. A legacy listing error was already
      // reported by the migration.
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && !(index === folders.length - 1)) {
        warnings.push(`skipped summoning reports: cannot list ${dir}: ${(error as Error).message}`);
      }
      continue;
    }
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const earlier = seen.get(name);
      if (earlier !== undefined) {
        // The Repo folder copy always wins. An identical legacy copy is a plain duplicate;
        // a different one (left by a migration conflict) is skipped with one warning.
        if (!(await sameBytes(path.join(earlier, name), path.join(dir, name)))) {
          warnings.push(
            `skipped summoning report ${name} in ${dir}: a different report with that name is in the Repo folder`,
          );
        }
        continue;
      } else {
        seen.set(name, dir);
      }
      try {
        const st = await stat(path.join(dir, name));
        withMtime.push({ name, mtimeMs: st.mtimeMs, dir });
      } catch (error) {
        warnings.push(`skipped summoning report ${name}: ${(error as Error).message}`);
      }
    }
  }
  if (withMtime.length === 0) {
    return { warnings };
  }
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const newest = withMtime.slice(0, 50);

  const wanted = safeCanonical(repoRoot);
  let report: NewestReport<T> | undefined;

  for (const { name, mtimeMs, dir } of newest) {
    let text: string;
    try {
      text = await readFile(path.join(dir, name), "utf8");
    } catch (error) {
      warnings.push(`skipped summoning report ${name}: ${(error as Error).message}`);
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch (error) {
      warnings.push(`skipped summoning report ${name}: invalid JSON (${(error as Error).message})`);
      continue;
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      warnings.push(`skipped summoning report ${name}: invalid report`);
      continue;
    }
    if (report !== undefined) {
      continue;
    }
    if (safeCanonical(parsed.data.repo) === wanted) {
      report = { name, path: path.join(dir, name), mtimeMs, data: parsed.data };
    }
  }

  return report === undefined ? { warnings } : { report, warnings };
}

const shaEntrySchema = z.object({ sha: z.string() }).passthrough();

const labelEntrySchema = z.object({ sha: z.string(), label: z.string() }).passthrough();

/**
 * Saved-report shape: everything the reader verifies, nothing it recomputes.
 * `confirmation` is optional so reports saved before it existed still read.
 */
const latestReportSchema = z
  .object({
    repo: z.string(),
    baseSha: z.string(),
    status: z.enum(["ok", "baseline-failed", "no-tests"]),
    confirmation: z.enum(["host", "rules", "llm"]).optional(),
    entries: z.array(labelEntrySchema),
    unguarded: z.array(shaEntrySchema),
    rejected: z.array(shaEntrySchema),
    llmErrors: z.array(shaEntrySchema),
    totals: z
      .object({
        commitsScanned: z.number(),
        candidates: z.number(),
        rejectedByLlm: z.number(),
        llmErrors: z.number(),
        unchecked: z.number(),
        skippedNothingToRevert: z.number().optional(),
        staleCleaned: z.number(),
        processed: z.number(),
        escaped: z.number(),
        buried: z.number(),
        lost: z.number(),
        unguarded: z.number(),
      })
      .passthrough(),
    warnings: z.array(z.string()),
  })
  .passthrough();

export type LatestReport =
  | { found: false; warnings: string[] }
  | {
      found: true;
      path: string;
      name: string;
      /** ISO timestamp of when the report file was saved. */
      savedAt: string;
      /** Milliseconds between the save and this read. */
      ageMs: number;
      /** Current HEAD, or null for an empty repo. */
      headSha: string | null;
      /** Whether the report's baseSha still equals the repo's HEAD. */
      baseIsHead: boolean;
      report: UnderworldReport;
      warnings: string[];
    };

/**
 * Read the newest saved Summoning report for a repo without running anything:
 * one `cat-file --batch-check` verifies every SHA, dropped items are counted
 * in a warning, and derived totals are recomputed from the kept entries.
 */
export async function readLatestReport(
  repo: string,
  deps: { hadesHome?: string; migrate?: boolean } = {},
): Promise<LatestReport> {
  const hadesHome = deps.hadesHome ?? defaultHadesHome();
  const validated = await validateRepo(repo);
  const { report: newest, warnings } = await findNewestReport(
    validated.repo,
    hadesHome,
    latestReportSchema,
    { migrate: deps.migrate ?? true },
  );
  if (newest === undefined) {
    return { found: false, warnings };
  }
  const data = newest.data;

  const shas = new Set<string>([data.baseSha]);
  for (const list of [data.entries, data.unguarded, data.rejected, data.llmErrors]) {
    for (const item of list) shas.add(item.sha);
  }
  const existing = await existingCommits(validated.repo, [...shas]);

  let dropped = 0;
  const keep = <T extends { sha: string }>(items: T[]): T[] =>
    items.filter((item) => {
      if (existing.has(item.sha)) return true;
      dropped += 1;
      return false;
    });
  const entries = keep(data.entries);
  const unguarded = keep(data.unguarded);
  const rejected = keep(data.rejected);
  const llmErrors = keep(data.llmErrors);
  if (!existing.has(data.baseSha)) {
    dropped += 1;
    warnings.push(`base commit ${data.baseSha} no longer exists in the repo`);
  }
  if (dropped > 0) {
    warnings.push(`dropped ${dropped} item(s) whose commits no longer exist`);
  }

  const count = (label: SummonLabel): number => entries.filter((e) => e.label === label).length;
  const head = validated.baseSha ?? null;
  // Sound: `saveReport` only writes full `UnderworldReport` JSON and the schema
  // above is passthrough, so the remaining fields survived the round trip.
  const saved = data as unknown as UnderworldReport;
  const unredacted: UnderworldReport = {
    ...saved,
    // Before this spec resurrect always required an LLM, so a report without
    // a confirmation field was written by the LLM path.
    confirmation: data.confirmation ?? "llm",
    entries: entries as unknown as SummonEntry[],
    unguarded: unguarded as unknown as UnguardedFix[],
    rejected: rejected as unknown as CommitNote[],
    llmErrors: llmErrors as unknown as CommitNote[],
    totals: {
      ...saved.totals,
      processed: entries.length,
      escaped: count("escaped"),
      buried: count("buried"),
      lost: count("lost"),
      unguarded: unguarded.length,
      rejectedByLlm: rejected.length,
      llmErrors: llmErrors.length,
    },
  };
  // Reports saved before this spec are covered on read.
  const report = redactUnderworldReport(unredacted, makeSecretRedactor(process.env));
  return {
    found: true,
    path: newest.path,
    name: newest.name,
    savedAt: new Date(newest.mtimeMs).toISOString(),
    ageMs: Date.now() - newest.mtimeMs,
    headSha: head,
    baseIsHead: head !== null && data.baseSha === head,
    report,
    warnings,
  };
}
