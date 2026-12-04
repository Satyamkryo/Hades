import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { HadesConfigError } from "../errors.js";
import { assertOutsideRepo } from "../home/inside.js";
import { judgmentsDir } from "../home/layout.js";
import type { HostPullDetails } from "../hosts/types.js";
import type { BriefFile, PagePart } from "./layout.js";
import type { BriefSource } from "./history.js";
import { assertJudgmentId, isJudgmentId, judgmentIdTime } from "./ids.js";
import type { CommitEntry, ResolvedTarget, TargetInput } from "./types.js";

/** A `judgmentId` stays valid this long after its Stored brief was made (Requirement 9.4). */
export const BRIEF_TTL_MS = 24 * 60 * 60 * 1000;
/** At most this many Stored briefs are kept per Repo (Requirement 9.8). */
export const MAX_STORED_BRIEFS = 20;

export interface StoredWardSection {
  wardedAt: string;
  osvMode: "online" | "offline" | "off";
  scanners: import("../runners/types.js").ScannerRun[];
  counts: import("../ward/types.js").ScanCounts;
  configFilesIgnored: { paths: string[]; more: number };
  findings: import("../ward/finding.js").Finding[];
  layout: { from: number; to: number }[];
  warnings: string[];
  incomplete: boolean;
  pending: import("../runners/types.js").ScannerName[];
  layoutVersion: number;
}

export interface StoredBriefV1 {
  schemaVersion: 1 | 2;
  judgmentId: string;
  /** Canonical Repo root. */
  repo: string;
  createdAt: string;
  expiresAt: string;
  headAtCreation: string | null;
  target: ResolvedTarget;
  /** Normalised input, for the later-page equality check. */
  input: { target: TargetInput; files?: string[] };
  pr?: HostPullDetails;
  diffSource?: "local" | "host";
  headLocal?: boolean;
  commits: CommitEntry[];
  /** More commits exist than `commits` lists. */
  commitsMore: boolean;
  /** Full diff and context, in brief order. */
  files: BriefFile[];
  /** One array per page. */
  layout: PagePart[][];
  /** What the brief showed, for checking Evidence refs. */
  shown: { shas: string[]; sources: BriefSource[]; hauntedFiles: string[]; escapedShas: string[] };
  warnings: string[];
  incomplete: boolean;
  /** Warding section (present only when `schemaVersion` is 2). */
  ward?: StoredWardSection;
}

const sha40 = z.string().regex(/^[0-9a-f]{40}$/);
const nonNeg = z.number().int().nonnegative();
const trueFlag = z.literal(true);

const lineSchema = z
  .object({
    kind: z.enum(["added", "deleted", "context"]),
    text: z.string(),
    base: nonNeg.optional(),
    new: nonNeg.optional(),
  })
  .strict();

const hunkSchema = z
  .object({
    baseStart: nonNeg,
    baseLines: nonNeg,
    newStart: nonNeg,
    newLines: nonNeg,
    section: z.string(),
    lines: z.array(lineSchema),
    noNewlineAtEnd: z.object({ base: trueFlag.optional(), new: trueFlag.optional() }).strict().optional(),
  })
  .strict();

const historySchema = z
  .object({
    at: sha40,
    echoes: z.array(
      z
        .object({
          sha: z.string(),
          confidence: z.enum(["said", "inferred", "none"]),
          text: z.string(),
          sourceId: z.string().optional(),
          prNumber: z.number().int().optional(),
          issueNumbers: z.array(z.number().int()),
        })
        .strict(),
    ),
    commits: z.array(z.object({ sha: z.string(), subject: z.string(), date: z.string() }).strict()),
    excerpts: z.array(z.object({ sha: z.string(), diff: z.string(), truncated: z.boolean() }).strict()),
    warnings: z.array(z.string()),
  })
  .strict();

const fileSchema = z
  .object({
    path: z.string().min(1),
    previousPath: z.string().optional(),
    status: z.enum(["added", "modified", "deleted", "renamed", "copied", "binary", "submodule"]),
    additions: nonNeg,
    deletions: nonNeg,
    hunks: z.array(hunkSchema),
    modeChange: z.object({ from: z.string(), to: z.string() }).strict().optional(),
    submodule: z.object({ from: z.string().nullable(), to: z.string().nullable() }).strict().optional(),
    symlink: z.object({ target: z.string().optional() }).strict().optional(),
    untracked: trueFlag.optional(),
    crlf: trueFlag.optional(),
    secretOmitted: trueFlag.optional(),
    lockfile: trueFlag.optional(),
    tooLarge: z.object({ bytes: nonNeg }).strict().optional(),
    patchMissing: trueFlag.optional(),
    unmerged: trueFlag.optional(),
    countsUnknown: trueFlag.optional(),
    diffOmitted: trueFlag.optional(),
    haunted: z.object({ score: z.number(), fixes: nonNeg, reverts: nonNeg, escapedCount: nonNeg }).strict(),
    escapedSouls: z.array(z.object({ sha: z.string(), subject: z.string(), report: z.string() }).strict()),
    relatedTests: z.array(z.string()),
    history: historySchema.optional(),
    historyOmitted: trueFlag.optional(),
  })
  .strict();

const partSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("index"), from: nonNeg, to: nonNeg }).strict(),
  z.object({ kind: z.literal("header"), file: nonNeg, level: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]) }).strict(),
  z
    .object({
      kind: z.literal("hunk"),
      file: nonNeg,
      hunk: nonNeg,
      itemFrom: nonNeg.optional(),
      itemTo: nonNeg.optional(),
      part: z.number().int().positive().optional(),
      of: z.number().int().positive().optional(),
    })
    .strict(),
]);

const targetKinds = ["uncommitted", "staged", "commit", "range", "branch", "unpushed", "pushed", "pr"] as const;

const targetInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("uncommitted") }).strict(),
  z.object({ kind: z.literal("staged") }).strict(),
  z.object({ kind: z.literal("commit"), rev: z.string() }).strict(),
  z.object({ kind: z.literal("range"), from: z.string(), to: z.string() }).strict(),
  z.object({ kind: z.literal("branch"), branch: z.string(), base: z.string().optional() }).strict(),
  z.object({ kind: z.literal("unpushed") }).strict(),
  z.object({ kind: z.literal("pushed"), count: z.number().int().optional() }).strict(),
  z.object({ kind: z.literal("pr"), number: z.number().int().optional(), url: z.string().optional() }).strict(),
]);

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

const wardSectionSchema = z
  .object({
    wardedAt: z.string(),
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
    findings: z.array(z.custom<import("../ward/finding.js").Finding>((v) => typeof v === "object" && v !== null)),
    layout: z.array(z.object({ from: z.number(), to: z.number() }).strict()),
    warnings: z.array(z.string()),
    incomplete: z.boolean(),
    pending: z.array(z.enum(["opengrep", "gitleaks", "osv"])),
    layoutVersion: z.number(),
  })
  .strict();

const storedBriefSchema = z
  .object({
    schemaVersion: z.literal(1),
    judgmentId: z.string().regex(/^j-[0-9a-f]{12}-[0-9a-f]{16}$/),
    repo: z.string().min(1),
    createdAt: z.string(),
    expiresAt: z.string(),
    headAtCreation: sha40.nullable(),
    target: z
      .object({
        kind: z.enum(targetKinds),
        baseSide: z.string(),
        newSide: z.string(),
        baseRef: z.string().optional(),
        fallback: z.literal("default-branch").optional(),
        mergeCommit: trueFlag.optional(),
        pr: z.number().int().optional(),
      })
      .strict(),
    input: z.object({ target: targetInputSchema, files: z.array(z.string()).optional() }).strict(),
    pr: z
      .object({
        number: z.number().int(),
        url: z.string(),
        state: z.enum(["open", "closed", "merged"]),
        draft: z.boolean(),
        title: z.string(),
        body: z.string(),
        base: z.object({ ref: z.string(), sha: z.string() }).strict(),
        head: z.object({ ref: z.string(), sha: z.string() }).strict(),
      })
      .strict()
      .optional(),
    diffSource: z.enum(["local", "host"]).optional(),
    headLocal: z.boolean().optional(),
    commits: z.array(z.object({ sha: z.string(), subject: z.string() }).strict()),
    commitsMore: z.boolean(),
    files: z.array(fileSchema),
    layout: z.array(z.array(partSchema)),
    shown: z
      .object({
        shas: z.array(z.string()),
        sources: z.array(
          z
            .object({
              id: z.string(),
              kind: z.enum(["commit-message", "pr-body", "review-comment", "issue-body"]),
              ref: z.string(),
              url: z.string().optional(),
              text: z.string(),
            })
            .strict(),
        ),
        hauntedFiles: z.array(z.string()),
        escapedShas: z.array(z.string()),
      })
      .strict(),
    warnings: z.array(z.string()),
    incomplete: z.boolean(),
  })
  .strict();

const storedBriefV2Schema = storedBriefSchema
  .extend({
    schemaVersion: z.literal(2),
    ward: wardSectionSchema.optional(),
  })
  .strict();

const storedBriefAnySchema = z.union([storedBriefSchema, storedBriefV2Schema]);

/** A Stored brief with an optional `ward` section (written by `judge` as v2). */
export type StoredBriefV2 = StoredBriefV1;

/** Any Stored brief version. */
export type StoredBrief = StoredBriefV1;

/** Result of looking a brief up. `unknown` and `expired` both mean "call judge again". */
export type BriefLookup =
  | { status: "found"; brief: StoredBrief }
  | { status: "unknown" | "expired"; warning?: string };

function briefFile(hadesHome: string, repo: string, id: string): string {
  assertJudgmentId(id);
  return path.join(judgmentsDir(hadesHome, repo), `${id}.json`);
}

async function parseBriefFile(file: string, id: string, now: number): Promise<BriefLookup> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { status: "unknown" };
  }
  let parsed: ReturnType<typeof storedBriefAnySchema.safeParse>;
  try {
    parsed = storedBriefAnySchema.safeParse(JSON.parse(text));
  } catch {
    return { status: "unknown", warning: `the Stored brief ${id} could not be read and was ignored` };
  }
  if (!parsed.success || parsed.data.judgmentId !== id) {
    return { status: "unknown", warning: `the Stored brief ${id} is not valid and was ignored` };
  }
  const brief = parsed.data as unknown as StoredBrief;
  const expires = Date.parse(brief.expiresAt);
  if (!Number.isFinite(expires) || expires <= now) return { status: "expired" };
  return { status: "found", brief };
}

/** Read the Stored brief `id` of this Repo. A bad id never touches the file system. */
export async function readBrief(
  hadesHome: string,
  repo: string,
  id: string,
  now: number = Date.now(),
): Promise<BriefLookup> {
  if (!isJudgmentId(id)) return { status: "unknown" };
  return parseBriefFile(briefFile(hadesHome, repo, id), id, now);
}

/**
 * Find a Stored brief by id without knowing its Repo (`submit_omens`): look in every Repo folder
 * under Hades home. Only the pattern-checked id becomes part of a path.
 */
export async function findBriefById(
  hadesHome: string,
  id: string,
  now: number = Date.now(),
): Promise<BriefLookup> {
  if (!isJudgmentId(id)) return { status: "unknown" };
  let entries: string[];
  try {
    entries = await readdir(hadesHome);
  } catch {
    return { status: "unknown" };
  }
  for (const entry of entries) {
    const file = path.join(hadesHome, entry, "judgments", `${id}.json`);
    try {
      if ((await stat(file)).isFile()) return parseBriefFile(file, id, now);
    } catch {
      // not in this folder
    }
  }
  return { status: "unknown" };
}

/** Names `<id>.json` of valid ids in the Repo's `judgments/` folder, oldest first (names sort by time). */
async function listBriefIds(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json") && isJudgmentId(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .sort();
}

/**
 * Remove expired Stored briefs of this Repo (id time plus 24 hours is not after `now`). Only
 * files whose names match the id pattern are touched; a removal error is a warning.
 * Refuses to remove inside the Repo, like `saveBrief`.
 */
export async function cleanupBriefs(hadesHome: string, repo: string, now: number = Date.now()): Promise<string[]> {
  const dir = judgmentsDir(hadesHome, repo);
  assertOutsideRepo(repo, dir);
  const warnings: string[] = [];
  for (const id of await listBriefIds(dir)) {
    if (judgmentIdTime(id) + BRIEF_TTL_MS > now) continue;
    try {
      await rm(path.join(dir, `${id}.json`), { force: true });
    } catch {
      warnings.push(`the expired Stored brief ${id} could not be removed`);
    }
  }
  return warnings;
}

/**
 * Save a Stored brief atomically: write a temporary file in the same folder, then rename. On any
 * failure the temporary file is removed and the Judgment fails (later pages and `submit_omens`
 * need the brief). Then the oldest briefs are removed until at most 20 remain. Refuses to write
 * inside the Repo. Returns warnings (removal errors).
 */
export async function saveBrief(hadesHome: string, brief: StoredBrief): Promise<string[]> {
  const repo = brief.repo;
  const dir = judgmentsDir(hadesHome, repo);
  const file = briefFile(hadesHome, repo, brief.judgmentId);
  assertOutsideRepo(repo, file);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, JSON.stringify(brief), { encoding: "utf8", flag: "wx" });
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw new HadesConfigError("could not save the Judgment brief");
  }
  const warnings: string[] = [];
  const ids = await listBriefIds(dir);
  const excess = Math.max(0, ids.length - MAX_STORED_BRIEFS);
  const prunable = ids.filter((id) => id !== brief.judgmentId);
  for (const id of prunable.slice(0, excess)) {
    try {
      await rm(path.join(dir, `${id}.json`), { force: true });
    } catch {
      warnings.push(`the old Stored brief ${id} could not be removed`);
    }
  }
  return warnings;
}

/**
 * Rewrite an existing Stored brief with its `ward` section (atomic, no cap
 * pruning). Used by `storeWard` inside the Judgment lock.
 */
export async function rewriteBrief(hadesHome: string, brief: StoredBriefV2): Promise<void> {
  const file = briefFile(hadesHome, brief.repo, brief.judgmentId);
  assertOutsideRepo(brief.repo, file);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, JSON.stringify(brief), { encoding: "utf8", flag: "wx" });
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw new HadesConfigError("could not save the Warding findings");
  }
}
