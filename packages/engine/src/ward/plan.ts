import { makeSecretFileMatcher } from "../classify/files.js";
import { HadesAbortError } from "../errors.js";
import { withIndexCopy } from "../review/git-read.js";
import { isLockfile } from "../review/lockfiles.js";
import { isScannerConfigFile } from "./config-files.js";
import { isBinaryContent, listIndex, listTree, readBlobs, readWorktreeFile } from "./read-content.js";
import type { SkipReason } from "./types.js";

/** At most this many files and bytes in a whole-repo Scan snapshot, in path order. */
export const MAX_PLAN_FILES = 20_000;
export const MAX_PLAN_BYTES = 200 * 1024 * 1024;

/** A scanned file with its New-side content (absent for Secret files). */
export interface PlanEntry {
  path: string;
  source: "tree" | "index" | "worktree";
  blob?: string;
  mode?: string;
  size?: number;
  content?: Buffer;
  secretFile?: boolean;
}

/** A Secret file that gitleaks may scan in place (content never read). */
export interface SecretFileCandidate {
  path: string;
  blob?: string;
}

export interface ScanPlan {
  entries: PlanEntry[];
  secretFiles: SecretFileCandidate[];
  skipped: Partial<Record<SkipReason, number>>;
  configFilesIgnored: { paths: string[]; more: number };
  warnings: string[];
  incomplete: boolean;
}

/** The note shown with ignored Scanner config files (they were not used). */
export const CONFIG_FILES_NOTE =
  "Scanner config files found in the scanned set were not used and no Scanner read them.";

const CONFIG_LIST_SHOWN = 50;

export function emptyPlan(): ScanPlan {
  return {
    entries: [],
    secretFiles: [],
    skipped: {},
    configFilesIgnored: { paths: [], more: 0 },
    warnings: [],
    incomplete: false,
  };
}

function skip(plan: ScanPlan, reason: SkipReason, path?: string): void {
  plan.skipped[reason] = (plan.skipped[reason] ?? 0) + 1;
  if (path !== undefined && reason === "scannerConfig") {
    if (plan.configFilesIgnored.paths.length < CONFIG_LIST_SHOWN) {
      plan.configFilesIgnored.paths.push(path);
    } else {
      plan.configFilesIgnored.more += 1;
    }
  }
}

function isSecretPath(relPath: string): boolean {
  return makeSecretFileMatcher()(relPath);
}

/**
 * The Stored brief's changed files that exist on the New side (not
 * `deleted`), limited to the Stored brief's `files` when it has them.
 * Lockfiles are included whether or not they were named.
 */
export function selectJudgmentPaths(
  briefFiles: { path: string; status: string }[],
  filesFilter?: string[],
): string[] {
  const filter = filesFilter !== undefined && filesFilter.length > 0 ? new Set(filesFilter) : undefined;
  const out: string[] = [];
  for (const file of briefFiles) {
    if (file.status === "deleted") continue;
    if (filter !== undefined && !filter.has(file.path) && !isLockfile(file.path)) continue;
    out.push(file.path);
  }
  return out;
}

interface Candidate {
  path: string;
  source: "tree" | "index" | "worktree";
  blob?: string;
  mode?: string;
  size?: number | null;
  symlink?: boolean;
  submodule?: boolean;
  unmerged?: boolean;
}

function classifyCandidate(
  plan: ScanPlan,
  candidate: Candidate,
  wanted: Set<string> | undefined,
): Candidate | undefined {
  if (wanted !== undefined && !wanted.has(candidate.path)) return undefined;
  if (isScannerConfigFile(candidate.path)) {
    skip(plan, "scannerConfig", candidate.path);
    return undefined;
  }
  if (isSecretPath(candidate.path)) {
    skip(plan, "secretFile");
    plan.secretFiles.push(
      candidate.blob !== undefined ? { path: candidate.path, blob: candidate.blob } : { path: candidate.path },
    );
    return undefined;
  }
  if (candidate.symlink) {
    skip(plan, "symlink");
    return undefined;
  }
  if (candidate.submodule) {
    skip(plan, "submodule");
    return undefined;
  }
  if (candidate.unmerged) {
    skip(plan, "unmerged");
    return undefined;
  }
  if (candidate.size !== undefined && candidate.size !== null && candidate.size > 2 * 1024 * 1024) {
    skip(plan, "tooLarge");
    return undefined;
  }
  return candidate;
}

interface Assembled {
  entries: PlanEntry[];
  secretFiles: SecretFileCandidate[];
}

/** Read blob contents for kept candidates, dropping binary non-Lockfiles. */
async function assembleTreeEntries(
  plan: ScanPlan,
  repo: string,
  candidates: Candidate[],
  indexFile?: string,
  signal?: AbortSignal,
): Promise<Assembled> {
  const withSize = candidates.filter(
    (c): c is Candidate & { blob: string; size: number } =>
      c.blob !== undefined && c.size !== undefined && c.size !== null,
  );
  const { contents } = await readBlobs(
    repo,
    withSize.map((c) => ({ id: c.blob, size: c.size })),
    indexFile === undefined ? { signal } : { indexFile, signal },
  );
  const entries: PlanEntry[] = [];
  for (const candidate of candidates) {
    if (signal?.aborted) throw new HadesAbortError();
    const content = candidate.blob !== undefined ? contents.get(candidate.blob) : undefined;
    if (content === undefined) continue;
    if (isBinaryContent(content, candidate.path)) {
      skip(plan, "binary");
      continue;
    }
    entries.push({
      path: candidate.path,
      source: candidate.source,
      blob: candidate.blob,
      mode: candidate.mode,
      size: candidate.size ?? undefined,
      content,
    });
  }
  return { entries, secretFiles: plan.secretFiles };
}

/**
 * Whole-repo plan: files tracked at HEAD (`ls-tree -r`), read with
 * `cat-file`. At most 20,000 files and 200 MB in path order; the rest is
 * `limit`. A null HEAD (no commits) gives an empty plan with no git calls.
 */
export async function buildWholeRepoPlan(
  repo: string,
  head: string | null,
  signal?: AbortSignal,
): Promise<ScanPlan> {
  const plan = emptyPlan();
  if (head === null) return plan;
  const listing = await listTree(repo, head, signal);
  let kept: Candidate[] = [];
  let bytes = 0;
  for (const entry of listing) {
    if (signal?.aborted) throw new HadesAbortError();
    const candidate = classifyCandidate(
      plan,
      {
        path: entry.path,
        source: "tree",
        blob: entry.blob,
        mode: entry.mode,
        size: entry.size,
        symlink: entry.mode === "120000",
        submodule: entry.type === "commit",
      },
      undefined,
    );
    if (candidate === undefined) continue;
    const size = entry.size ?? 0;
    if (kept.length >= MAX_PLAN_FILES || bytes + size > MAX_PLAN_BYTES) {
      skip(plan, "limit");
      continue;
    }
    kept.push(candidate);
    bytes += size;
  }
  if ((plan.skipped["limit"] ?? 0) > 0) {
    plan.incomplete = true;
    plan.warnings.push(
      "the scan holds at most 20,000 files and 200 MB; the rest was skipped and the result is incomplete; to scan a smaller scope, call judge then ward with its judgmentId",
    );
  }
  const assembled = await assembleTreeEntries(plan, repo, kept, undefined, signal);
  plan.entries = assembled.entries;
  return plan;
}

function treeCandidates(
  plan: ScanPlan,
  listing: { path: string; blob: string; mode: string; type: string; size: number | null }[],
  wanted: Set<string>,
  source: "tree" | "index",
): Candidate[] {
  const kept: Candidate[] = [];
  for (const entry of listing) {
    const candidate = classifyCandidate(
      plan,
      {
        path: entry.path,
        source,
        blob: entry.blob,
        mode: entry.mode,
        size: entry.size,
        symlink: entry.mode === "120000",
        submodule: entry.type === "commit",
      },
      wanted,
    );
    if (candidate !== undefined) kept.push(candidate);
  }
  return kept;
}

/**
 * Plan for `commit`, `range`, `branch`, `unpushed`, `pushed` and `pr` (head
 * local): the New-side tree filtered to the brief's changed paths.
 */
export async function buildCommitPlan(
  repo: string,
  newSide: string,
  briefFiles: { path: string; status: string }[],
  filesFilter: string[] | undefined,
  signal?: AbortSignal,
): Promise<ScanPlan> {
  const plan = emptyPlan();
  const wanted = new Set(selectJudgmentPaths(briefFiles, filesFilter));
  const listing = await listTree(repo, newSide, signal);
  const wantedListing = listing.filter((e) => wanted.has(e.path));
  const kept = treeCandidates(plan, wantedListing, wanted, "tree");
  const assembled = await assembleTreeEntries(plan, repo, kept, undefined, signal);
  plan.entries = assembled.entries;
  return plan;
}

/**
 * Plan for `staged`: the index through `withIndexCopy`
 * (`ls-files -s -z` plus `cat-file --batch-check` for sizes).
 */
export async function buildStagedPlan(
  repo: string,
  briefFiles: { path: string; status: string }[],
  filesFilter: string[] | undefined,
  signal?: AbortSignal,
): Promise<ScanPlan> {
  const plan = emptyPlan();
  const wanted = new Set(selectJudgmentPaths(briefFiles, filesFilter));
  // Listing (`ls-files -s -z` plus `cat-file --batch-check`) in its own index copy.
  const { entries: indexEntries, sizes } = await listIndex(repo, signal);
  const kept: Candidate[] = [];
  for (const entry of indexEntries) {
    if (signal?.aborted) throw new HadesAbortError();
    const candidate = classifyCandidate(
      plan,
      {
        path: entry.path,
        source: "index",
        blob: entry.blob,
        mode: entry.mode,
        size: sizes.get(entry.blob) ?? null,
        unmerged: entry.stage > 0,
      },
      wanted,
    );
    if (candidate !== undefined) kept.push(candidate);
  }
  // Blob contents through a second index copy.
  const assembled = await withIndexCopy(repo, async (indexFile) =>
    assembleTreeEntries(plan, repo, kept, indexFile ?? undefined, signal),
  );
  plan.entries = assembled.entries;
  return plan;
}

/**
 * Plan for `uncommitted`: no git calls; the engine reads the working tree
 * (tracked and untracked files listed in the Stored brief).
 */
export async function buildUncommittedPlan(
  repoRoot: string,
  briefFiles: { path: string; status: string }[],
  filesFilter: string[] | undefined,
  signal?: AbortSignal,
): Promise<ScanPlan> {
  const plan = emptyPlan();
  const wanted = new Set(selectJudgmentPaths(briefFiles, filesFilter));
  const ordered = [...wanted].sort();
  for (const relPath of ordered) {
    if (signal?.aborted) throw new HadesAbortError();
    if (isScannerConfigFile(relPath)) {
      skip(plan, "scannerConfig", relPath);
      continue;
    }
    const read = await readWorktreeFile(repoRoot, relPath, signal);
    if (!read.ok) {
      if (read.reason === "secretFile") {
        skip(plan, "secretFile");
        plan.secretFiles.push({ path: relPath });
      } else {
        skip(plan, read.reason);
      }
      continue;
    }
    if (isBinaryContent(read.content, relPath)) {
      skip(plan, "binary");
      continue;
    }
    plan.entries.push({ path: relPath, source: "worktree", size: read.content.length, content: read.content });
  }
  return plan;
}
