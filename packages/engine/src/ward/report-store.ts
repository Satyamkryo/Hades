import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { HadesAbortError, HadesConfigError } from "../errors.js";
import { assertOutsideRepo, canonicalForComparison } from "../home/inside.js";
import { wardingsDir } from "../home/layout.js";
import type { OsvMode, ScannerName, ScannerRun } from "../runners/types.js";
import type { Finding } from "./finding.js";
import { assertWardId, createWardId, isWardId } from "./ids.js";
import type { ScanCounts } from "./types.js";

const WARD_ID_PATTERN = /^w-[0-9a-f]{12}-[0-9a-f]{16}$/;

/** A saved whole-repo Warding report (strict on read). */
export interface WardReport {
  schemaVersion: 1;
  wardId: string;
  repo: string;
  head: string | null;
  createdAt: string;
  osvMode: OsvMode;
  scanners: ScannerRun[];
  counts: ScanCounts;
  configFilesIgnored: { paths: string[]; more: number };
  findings: Finding[];
  layout: { from: number; to: number }[];
  warnings: string[];
  incomplete: boolean;
  pending: ScannerName[];
  layoutVersion: number;
}

const scannerRunSchema = z
  .object({
    scanner: z.enum(["opengrep", "gitleaks", "osv"]),
    status: z.enum([
      "ran",
      "notInstalled",
      "tooOld",
      "downloading",
      "notRequested",
      "disabled",
      "nothingToScan",
      "failed",
      "timedOut",
      "outputTooLarge",
    ]),
    version: z.string().optional(),
    durationMs: z.number(),
    findings: z.number(),
    message: z.string().optional(),
    installHint: z.string().optional(),
    osvMode: z.enum(["online", "offline", "off"]).optional(),
    source: z.enum(["env", "path", "managed"]).optional(),
    downloaded: z.boolean().optional(),
    pathTooOld: z.string().optional(),
    download: z
      .object({
        version: z.string(),
        bytes: z.number(),
        total: z.number(),
        byOtherProcess: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();

const wardReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    wardId: z.string().regex(WARD_ID_PATTERN),
    repo: z.string().min(1),
    head: z.string().nullable(),
    createdAt: z.string(),
    osvMode: z.enum(["online", "offline", "off"]),
    scanners: z.array(scannerRunSchema),
    counts: z
      .object({
        filesScanned: z.number(),
        bytesScanned: z.number(),
        secretFilesInPlace: z.number(),
        skipped: z.record(z.string(), z.number()),
      })
      .strict(),
    configFilesIgnored: z.object({ paths: z.array(z.string()), more: z.number() }).strict(),
    findings: z.array(z.custom<Finding>((v) => typeof v === "object" && v !== null)),
    layout: z.array(z.object({ from: z.number(), to: z.number() }).strict()),
    warnings: z.array(z.string()),
    incomplete: z.boolean(),
    pending: z.array(z.enum(["opengrep", "gitleaks", "osv"])),
    layoutVersion: z.number(),
  })
  .strict();

/** At most this many Warding reports are kept per Repo. */
export const MAX_WARDINGS = 50;
const RENAME_TRIES = 5;
const RENAME_WAIT_MS = 50;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function reportFile(hadesHome: string, repo: string, wardId: string): string {
  assertWardId(wardId);
  return path.join(wardingsDir(hadesHome, repo), `${wardId}.json`);
}

async function writeAtomic(file: string, text: string, signal?: AbortSignal): Promise<boolean> {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmp, text, { encoding: "utf8", flag: "wx" });
    // A cancelled save publishes nothing: remove the temp file and abort
    // before the final rename (callers must not swallow the abort).
    if (signal?.aborted) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new HadesAbortError();
    }
    for (let attempt = 1; ; attempt++) {
      // An abort during the retry wait publishes nothing: remove the temp
      // file and abort instead of renaming into place.
      if (signal?.aborted) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw new HadesAbortError();
      }
      try {
        await rename(tmp, file);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const retry = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!retry || attempt >= RENAME_TRIES) throw error;
        await sleep(RENAME_WAIT_MS);
      }
    }
  } catch (error) {
    if (error instanceof HadesAbortError) throw error;
    await rm(tmp, { force: true }).catch(() => undefined);
    return false;
  }
}

function sameRepo(a: string, b: string): boolean {
  try {
    return canonicalForComparison(a) === canonicalForComparison(b);
  } catch {
    return a === b;
  }
}

/**
 * Save a whole-repo Warding report atomically, then remove the oldest (by id
 * time) until at most 50 remain. Only names matching the `wardId` pattern are
 * touched. Returns the `wardId` (a new one when `report.wardId` is absent).
 */
export async function saveWarding(
  hadesHome: string,
  repo: string,
  report: Omit<WardReport, "wardId" | "repo" | "schemaVersion"> & { wardId?: string },
  now: number = Date.now(),
  signal?: AbortSignal,
): Promise<{ wardId: string; path: string }> {
  const wardId = report.wardId ?? createWardId(now);
  assertWardId(wardId);
  const dir = wardingsDir(hadesHome, repo);
  const file = path.join(dir, `${wardId}.json`);
  assertOutsideRepo(repo, file);
  const full: WardReport = {
    schemaVersion: 1,
    wardId,
    repo,
    ...report,
  };
  await mkdir(dir, { recursive: true });
  const saved = await writeAtomic(file, JSON.stringify(full), signal);
  if (!saved) throw new HadesConfigError("could not save the Warding report");
  // Cap: oldest by id time first; only pattern-matching names.
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return { wardId, path: file };
  }
  const ids = names
    .filter((n) => n.endsWith(".json") && isWardId(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .sort();
  const excess = Math.max(0, ids.length - MAX_WARDINGS);
  for (const id of ids.slice(0, excess)) {
    try {
      await rm(path.join(dir, `${id}.json`), { force: true });
    } catch {
      // A removal failure is ignored here; the next save retries the cap.
    }
  }
  void WARD_ID_PATTERN;
  return { wardId, path: file };
}

export interface NewestWarding {
  report: WardReport;
  path: string;
  mtimeMs: number;
}

/**
 * The newest Warding report of a Repo: newest 50 `*.json` by modification
 * time, Repo paths compared after normalisation, invalid files skipped with
 * one warning each.
 */
export async function findNewestWarding(
  hadesHome: string,
  repoRoot: string,
): Promise<{ found?: NewestWarding; warnings: string[] }> {
  const warnings: string[] = [];
  const dir = wardingsDir(hadesHome, repoRoot);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { warnings };
  }
  const withTime: { name: string; mtimeMs: number }[] = [];
  for (const name of names.filter((n) => n.endsWith(".json") && isWardId(n.slice(0, -5)))) {
    try {
      withTime.push({ name, mtimeMs: (await stat(path.join(dir, name))).mtimeMs });
    } catch {
      warnings.push(`skipped Warding ${name}: it could not be read`);
    }
  }
  withTime.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
  const read: { name: string; text: string | null; observed: number }[] = [];
  for (const { name, mtimeMs } of withTime.slice(0, 50)) {
    const file = path.join(dir, name);
    try {
      const handle = await open(file, "r");
      try {
        read.push({ name, text: await handle.readFile("utf8"), observed: (await handle.stat()).mtimeMs });
      } finally {
        await handle.close();
      }
    } catch {
      warnings.push(`skipped Warding ${name}: it could not be read`);
      read.push({ name, text: null, observed: mtimeMs });
    }
  }
  if (read.some((r, i) => r.observed !== withTime[i]!.mtimeMs)) {
    read.sort((a, b) => b.observed - a.observed || (a.name < b.name ? 1 : -1));
  }
  for (const { name, text, observed } of read) {
    if (text === null) continue;
    const file = path.join(dir, name);
    let parsed: ReturnType<typeof wardReportSchema.safeParse>;
    try {
      parsed = wardReportSchema.safeParse(JSON.parse(text));
    } catch {
      warnings.push(`skipped Warding ${name}: it could not be read`);
      continue;
    }
    if (!parsed.success || parsed.data.wardId !== name.slice(0, -5)) {
      warnings.push(`skipped Warding ${name}: it is not valid`);
      continue;
    }
    if (sameRepo(parsed.data.repo, repoRoot)) {
      return { found: { report: parsed.data as WardReport, path: file, mtimeMs: observed }, warnings };
    }
  }
  return { warnings };
}

/** Read one Warding report by `wardId`. A bad id never touches the file system. */
export async function readWarding(
  hadesHome: string,
  repo: string,
  wardId: string,
): Promise<
  | { status: "found"; report: WardReport; path: string }
  | { status: "unknown"; warning?: string }
> {
  if (!isWardId(wardId)) return { status: "unknown" };
  const file = reportFile(hadesHome, repo, wardId);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { status: "unknown" };
  }
  let parsed: ReturnType<typeof wardReportSchema.safeParse>;
  try {
    parsed = wardReportSchema.safeParse(JSON.parse(text));
  } catch {
    return { status: "unknown", warning: `the Warding ${wardId} could not be read and was ignored` };
  }
  if (!parsed.success || parsed.data.wardId !== wardId) {
    return { status: "unknown", warning: `the Warding ${wardId} is not valid and was ignored` };
  }
  const report = parsed.data as WardReport;
  if (!sameRepo(report.repo, repo)) return { status: "unknown" };
  return { status: "found", report, path: file };
}
