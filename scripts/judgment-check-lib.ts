// Pure helpers for scripts/judgment-check.ts (spec: judgment, task 14.1). Nothing here starts the
// server, clones a repo or touches ~/.hades: they take paths and values as arguments, so they can
// be tested on a fixture repo.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  diffListings,
  listGit,
  sharedIndexHashes,
  splitAllowed,
} from "../packages/engine/test/helpers/git-dir.js";

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

export interface CheckArgs {
  /** Merged pull request whose head commit is in the local history (local diff path). */
  pr: number | undefined;
  /** Pull request whose head commit is not local (host diff path). */
  prHost: number | undefined;
  range: { from: string; to: string };
  dayjs: string;
}

function positiveInt(name: string, value: string | undefined): number {
  if (value === undefined || !/^[1-9][0-9]{0,9}$/.test(value)) throw new Error(`--${name} needs a positive whole number`);
  return Number(value);
}

function ref(name: string, value: string): string {
  if (value === "" || value.startsWith("-") || /[\u0000-\u001f\u007f\s]/.test(value)) {
    throw new Error(`--${name}: "${value}" is not a usable git ref`);
  }
  return value;
}

/** `--pr <n>`, `--pr-host <n>`, `--range <from>..<to>` (default `HEAD~5..HEAD`), `--dayjs <path>`. */
export function parseArgs(argv: readonly string[]): CheckArgs {
  const out: CheckArgs = { pr: undefined, prHost: undefined, range: { from: "HEAD~5", to: "HEAD" }, dayjs: "E:\\demo\\dayjs" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case "--pr":
        out.pr = positiveInt("pr", value);
        break;
      case "--pr-host":
        out.prHost = positiveInt("pr-host", value);
        break;
      case "--range": {
        const parts = (value ?? "").split("..");
        if (parts.length !== 2 || parts[0] === "" || parts[1] === "") throw new Error("--range needs <from>..<to>");
        out.range = { from: ref("range", parts[0]!), to: ref("range", parts[1]!) };
        break;
      }
      case "--dayjs":
        if (value === undefined || value === "") throw new Error("--dayjs needs a path");
        out.dayjs = value;
        break;
      default:
        throw new Error(`unknown argument: ${String(flag)}`);
    }
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Scripted Omens
// ---------------------------------------------------------------------------------------------

/** The part of a `judge` page the script reads. */
export interface PageLike {
  files: {
    path: string;
    header?: { history?: { sources?: { id: string; text?: string }[] } };
    hunks: { lines: { kind: "added" | "deleted" | "context"; text: string; base?: number; new?: number; fragment?: unknown }[] }[];
  }[];
}

export interface PlannedOmen {
  omen: Record<string, unknown>;
  /** `accepted` or the rejection code this Omen must get. */
  expect: string;
}

export interface OmenScript {
  omens: PlannedOmen[];
  /** The fixed version of the `quote-mismatch` Omen, to resubmit. */
  corrected: PlannedOmen | undefined;
  summary: string;
  /** What could not be built from this brief (for example no deleted line), shown in the report. */
  notes: string[];
}

interface ShownLine {
  file: string;
  line: number;
  text: string;
}

const SECRET_FILE = ".env.judgment-check";

/**
 * Build the scripted Omens for one Judgment from its pages (no Host AI): one valid Omen per
 * severity on Shown added lines (on Shown deleted lines with `side: "base"` when no added line is
 * shown), always one valid `side: "base"` Omen when a deleted line is shown, one valid `said`
 * echo from a shown Source, and one Omen for each of `lines-not-in-diff`, `quote-mismatch`,
 * `unknown-evidence`, `invalid-echo` and `secret-file`. `random` makes the bogus quote unique.
 */
export function buildOmenScript(pages: readonly PageLike[], random: string = randomBytes(4).toString("hex")): OmenScript {
  const added: ShownLine[] = [];
  const deleted: ShownLine[] = [];
  const sources: { id: string; text: string }[] = [];
  for (const page of pages) {
    for (const file of page.files) {
      for (const source of file.header?.history?.sources ?? []) {
        const first = (source.text ?? "").split(/\r?\n/, 1)[0]?.trim() ?? "";
        if (first !== "" && sources.length < 5) sources.push({ id: source.id, text: first.slice(0, 300) });
      }
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.fragment !== undefined || line.text.trim() === "" || line.text.length > 1000) continue;
          if (line.kind === "added" && line.new !== undefined) added.push({ file: file.path, line: line.new, text: line.text });
          if (line.kind === "deleted" && line.base !== undefined) deleted.push({ file: file.path, line: line.base, text: line.text });
        }
      }
    }
  }
  const notes: string[] = [];
  const omens: PlannedOmen[] = [];
  const base = "Scripted check Omen from judgment-check.";
  // Omens go on Shown added lines; a Judgment that only deletes lines (for example a range that
  // removes code) gets them on Shown deleted lines instead, with side "base".
  const onBase = added.length === 0;
  const shown = onBase ? deleted : added;
  if (shown.length === 0) {
    notes.push("no added or deleted line is shown in this Judgment, so no valid Omen could be built");
    return { omens, corrected: undefined, summary: "Scripted walkthrough from judgment-check.", notes };
  }
  if (onBase) notes.push("no added line is shown in this Judgment, so every Omen was built on deleted lines with side \"base\"");
  const at = (i: number): ShownLine => shown[i % shown.length]!;
  const on = (l: ShownLine, extra: Record<string, unknown>): Record<string, unknown> => ({
    file: l.file, ...(onBase ? { side: "base" } : {}), lines: [l.line, l.line], explanation: base, ...extra,
  });
  (["critical", "warning", "nitpick"] as const).forEach((severity, i) => {
    const l = at(i);
    omens.push({ omen: on(l, { severity, title: `Valid ${severity} check`, quote: l.text }), expect: "accepted" });
  });
  const del = deleted[0];
  if (del !== undefined) {
    omens.push({
      omen: { file: del.file, side: "base", lines: [del.line, del.line], severity: "nitpick", title: "Valid base-side check", explanation: base, quote: del.text },
      expect: "accepted",
    });
  } else {
    notes.push("no deleted line is shown in this Judgment, so no side \"base\" Omen was built");
  }
  const source = sources[0];
  if (source !== undefined) {
    omens.push({
      omen: on(at(3), { severity: "nitpick", title: "Valid said-echo check", echo: { confidence: "said", sourceId: source.id, text: source.text } }),
      expect: "accepted",
    });
  } else {
    notes.push("no Source with text is shown in this Judgment, so no said echo was built");
  }
  const l = at(0);
  omens.push({ omen: on(l, { lines: [999_999, 999_999], severity: "warning", title: "Lines-not-in-diff check" }), expect: "lines-not-in-diff" });
  const badQuote = { severity: "warning", title: "Quote-mismatch check", quote: `NOT-IN-THE-DIFF-${random}` };
  omens.push({ omen: on(l, badQuote), expect: "quote-mismatch" });
  omens.push({
    omen: on(l, { severity: "warning", title: "Unknown-evidence check", evidence: [{ kind: "commit", sha: `${"0".repeat(39)}1` }] }),
    expect: "unknown-evidence",
  });
  omens.push({
    omen: on(l, { severity: "warning", title: "Invalid-echo check", echo: { confidence: "said", sourceId: "commit:0000000", text: "never said" } }),
    expect: "invalid-echo",
  });
  omens.push({
    omen: { file: SECRET_FILE, lines: [1, 1], severity: "warning", title: "Secret-file check", explanation: base },
    expect: "secret-file",
  });
  const corrected: PlannedOmen = {
    omen: on(l, { severity: "warning", title: "Quote-mismatch check (corrected)", quote: l.text }),
    expect: "accepted",
  };
  return { omens, corrected, summary: "Scripted walkthrough from judgment-check.", notes };
}

/** Compare a `submit_omens` result with what the script expected. Returns the problems found. */
export function checkSubmitResult(
  planned: readonly PlannedOmen[],
  result: { accepted: { index: number }[]; rejected: { index: number; code: string }[] },
): string[] {
  const problems: string[] = [];
  const accepted = new Set(result.accepted.map((a) => a.index));
  const rejected = new Map(result.rejected.map((r) => [r.index, r.code]));
  planned.forEach((p, index) => {
    const got = accepted.has(index) ? "accepted" : (rejected.get(index) ?? "missing from the result");
    if (got !== p.expect) problems.push(`Omen ${index} (${String(p.omen["title"])}): expected ${p.expect}, got ${got}`);
  });
  return problems;
}

/** Rejection codes counted, for the summary. */
export function tallyCodes(result: { rejected: { code: string }[] }): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of result.rejected) out[r.code] = (out[r.code] ?? 0) + 1;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Planting changes in the throwaway clone
// ---------------------------------------------------------------------------------------------

/** Two tracked source files for the edits: JavaScript or TypeScript, not tests, not generated, not vendored. */
export function pickSourceFiles(tracked: readonly string[]): [string, string] | undefined {
  const ok = tracked.filter(
    (f) =>
      /\.(js|ts|mjs|cjs)$/.test(f) &&
      !/(^|\/)(test|tests|__tests__|node_modules|dist|build|types|locale)(\/|$)/.test(f) &&
      !/\.(test|spec|d)\.[a-z]+$/.test(f) &&
      !/\.min\./.test(f),
  );
  const sorted = [...ok].sort();
  return sorted.length >= 2 ? [sorted[0]!, sorted[1]!] : undefined;
}

// ---------------------------------------------------------------------------------------------
// Repo snapshots
// ---------------------------------------------------------------------------------------------

export interface RepoSnapshot {
  head: string;
  /** `git status --porcelain=v2`, taken with `--no-optional-locks` on an index copy. */
  status: string;
  index: { sha256: string; mtimeMs: number } | null;
  /** Names, sizes and modification times of everything under `.git`. */
  listing: Map<string, string>;
  shared: Map<string, string>;
  indexBytes: Buffer | null;
  worktrees: string;
  /** Worktree content hashes (`sha256:<hex>`, `dir`, or `error:<code>`) by repo-relative path. */
  worktree: Map<string, string>;
}

function git(repo: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
}

/** Repo-relative paths of tracked files plus untracked-but-not-ignored files, NUL-separated. */
function listWorktreeFiles(repo: string, indexEnv: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const args of [
    ["--no-optional-locks", "ls-files", "-z"],
    ["--no-optional-locks", "ls-files", "-z", "--others", "--exclude-standard"],
  ]) {
    for (const p of git(repo, args, indexEnv).split("\0")) {
      if (p !== "" && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

/** Content hash of one worktree file: `sha256:<hex>`, `dir`, or `error:<code>`. */
function hashWorktreeFile(repo: string, rel: string): string {
  const abs = path.join(repo, rel);
  try {
    if (statSync(abs).isDirectory()) return "dir";
    return `sha256:${createHash("sha256").update(readFileSync(abs)).digest("hex")}`;
  } catch (error) {
    return `error:${(error as NodeJS.ErrnoException).code ?? "unknown"}`;
  }
}

/**
 * HEAD, status, the index hash and mtime, a full listing of `.git`, the shared-index files,
 * worktree content hashes and `worktree list`. Status and file listing run on a copy of the
 * index in a temporary folder (removed again), with `--no-optional-locks`, so taking the
 * snapshot does not change the Repo.
 */
export function takeSnapshot(repo: string): RepoSnapshot {
  const indexFile = path.join(repo, ".git", "index");
  const hasIndex = existsSync(indexFile);
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hades-judgment-check-index-"));
  let status: string;
  let worktree: Map<string, string>;
  try {
    const indexEnv: NodeJS.ProcessEnv = hasIndex ? { GIT_INDEX_FILE: path.join(tmp, "index") } : {};
    if (hasIndex) copyFileSync(indexFile, path.join(tmp, "index"));
    status = git(repo, ["--no-optional-locks", "status", "--porcelain=v2"], indexEnv);
    worktree = new Map(listWorktreeFiles(repo, indexEnv).map((p) => [p, hashWorktreeFile(repo, p)]));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const indexBytes = hasIndex ? readFileSync(indexFile) : null;
  return {
    head: git(repo, ["rev-parse", "HEAD"]).trim(),
    status,
    index: indexBytes === null ? null : { sha256: createHash("sha256").update(indexBytes).digest("hex"), mtimeMs: statSync(indexFile).mtimeMs },
    listing: listGit(repo),
    shared: sharedIndexHashes(repo),
    indexBytes,
    worktrees: git(repo, ["worktree", "list"]),
    worktree,
  };
}

export interface SnapshotComparison {
  /** Empty when the Repo is unchanged (apart from the allowance). */
  differences: string[];
  /** The one allowed difference: the mtime of the shared index the index points to. */
  allowed: string[];
}

/**
 * Compare two snapshots. The only difference that is allowed is the modification time of the
 * `.git/sharedindex.<sha>` file the index points to, with identical bytes and size (the same
 * allowance, and the same helper, as property 1). Anything else is a difference.
 */
/**
 * Worktree content differences: porcelain status alone cannot see a second edit to an
 * already-dirty file (its status line is unchanged), so content hashes are compared too.
 */
function diffWorktree(before: Map<string, string>, after: Map<string, string>): string[] {
  const differences: string[] = [];
  for (const [p, hash] of before) {
    const newer = after.get(p);
    if (newer === undefined) differences.push(`worktree file removed: ${p}`);
    else if (newer !== hash) differences.push(`worktree content changed: ${p}`);
  }
  for (const p of after.keys()) {
    if (!before.has(p)) differences.push(`worktree file added: ${p}`);
  }
  return differences;
}

export function compareSnapshots(before: RepoSnapshot, after: RepoSnapshot): SnapshotComparison {
  const differences: string[] = [];
  if (before.head !== after.head) differences.push(`HEAD changed: ${before.head} -> ${after.head}`);
  if (before.status !== after.status) differences.push("git status changed");
  if (before.worktrees !== after.worktrees) differences.push("worktree list changed");
  if (before.index?.sha256 !== after.index?.sha256) differences.push("the index bytes changed");
  if (before.index?.mtimeMs !== after.index?.mtimeMs) differences.push("the index modification time changed");
  differences.push(...diffWorktree(before.worktree, after.worktree));
  const split = splitAllowed(before.listing, after.listing, before.shared, after.shared, after.indexBytes);
  differences.push(...split.rest.map((c) => `.git: ${c}`));
  return { differences, allowed: split.allowed };
}

/** Plain listing differences, for messages (re-exported so the script needs one import). */
export { diffListings };

// ---------------------------------------------------------------------------------------------
// Marker search
// ---------------------------------------------------------------------------------------------

function filesUnder(dir: string, out: string[] = []): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    // A missing folder holds no marker; any other listing failure must fail the check.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw new Error(`cannot list ${dir}: ${(error as Error).message}`);
  }
  for (const name of names) {
    const abs = path.join(dir, name);
    try {
      if (statSync(abs).isDirectory()) filesUnder(abs, out);
      else out.push(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`cannot stat ${abs}: ${(error as Error).message}`);
      }
      // gone while listing
    }
  }
  return out;
}

/**
 * Where does `marker` appear? Searches the given texts (tool results, as JSON or plain text,
 * each with a label) and every file under the given folders (Stored briefs, verdicts, cache).
 * Returns one entry per hit; an empty list means the marker is nowhere. Files that cannot
 * be read (other than ones that vanished while listing) are reported by throwing, so an I/O
 * failure cannot pass as "the marker is absent"; a readable folder with no marker returns [].
 */
export function findMarker(
  marker: string,
  texts: readonly { label: string; text: string }[],
  folders: readonly string[],
): string[] {
  const hits: string[] = [];
  for (const { label, text } of texts) if (text.includes(marker)) hits.push(`result: ${label}`);
  const unreadable: string[] = [];
  for (const folder of folders) {
    for (const file of filesUnder(folder)) {
      try {
        if (readFileSync(file).includes(marker)) hits.push(`file: ${file}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // gone while listing
        unreadable.push(`${file}: ${(error as Error).message}`);
      }
    }
  }
  if (unreadable.length > 0) throw new Error(`cannot search for the marker: ${unreadable.join("; ")}`);
  return hits;
}
