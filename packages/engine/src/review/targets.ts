import { normalizeTargetFile } from "../ask/options.js";
import { HadesAbortError, HadesConfigError } from "../errors.js";
import type { ValidatedRepo } from "../repo/validate.js";
import { markSecretRecords } from "./classify.js";
import { buildDiffFiles, JudgmentParseError, splitCombinedDiff, type DiffFile } from "./diff-parse.js";
import { EMPTY_TREE, reviewGit, withIndexCopy } from "./git-read.js";
import type { CommitEntry, ResolvedTarget, TargetInput, TargetRead } from "./types.js";
import { readUntracked } from "./untracked.js";

const HEX_40 = /^[0-9a-f]{40}$/;
/** The commits list keeps this many commits; `LOG` asks for one more to know whether there are more. */
export const MAX_COMMITS = 200;
const FIELD_MAX_CHARS = 200;
const PUSHED_DEFAULT = 5;
const PUSHED_MAX = 50;

/** Per-call config that makes `diff` headers predictable whatever the user's git config says. */
const DIFF_CONFIG = ["-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"];
/**
 * One call gives exact paths and modes (`--raw -z`), line counts (`--numstat -z`) and hunks
 * (`-p`); `-M -C` detect renames and copies; `--no-ext-diff --no-textconv` stop user diff
 * drivers from running programs.
 */
const DIFF_FLAGS = [
  "--raw", "--numstat", "-p", "-z", "-M", "-C", "--no-abbrev", "--unified=3", "--no-color",
  "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short",
];

export interface ReadTargetOptions {
  signal?: AbortSignal;
  /** The `files` input: a named untracked Lockfile is read like any file. */
  files?: readonly string[];
}

/** A commit read by `readLog`. */
export interface LogRecord extends CommitEntry {
  parents: string[];
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HadesAbortError();
}

/** Requirement 3.3: a non-empty string of at most 200 characters that does not start with `-`. */
function checkField(field: string, value: unknown): string {
  if (
    typeof value !== "string" ||
    value === "" ||
    value.length > FIELD_MAX_CHARS ||
    value.startsWith("-") ||
    value.includes("\0")
  ) {
    throw new HadesConfigError(
      `${field} must be a non-empty string of at most ${FIELD_MAX_CHARS} characters that does not start with "-"`,
    );
  }
  return value;
}

/** `refs/remotes/origin/main` shown as `origin/main`, `refs/heads/main` as `main`. */
function shortRef(ref: string): string {
  return ref.replace(/^refs\/(?:remotes|heads)\//, "");
}

/**
 * R(v): resolve one value to exactly one commit. The end-of-options marker means the value can
 * never be read as a git option. Fails with a tool error that names the field.
 */
async function resolveCommit(
  repo: string,
  field: string,
  value: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  throwIfAborted(signal);
  const out = await reviewGit(
    repo,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${value}^{commit}`],
    { allowFail: true, ...(signal ? { signal } : {}) },
  );
  const sha = out.stdout.trim();
  if (out.code !== 0 || !HEX_40.test(sha)) {
    throw new HadesConfigError(`${field} does not resolve to a commit in this Repo`);
  }
  return sha;
}

/** DEF: the Default branch (origin/HEAD, else main, else master), one `for-each-ref` call. */
async function defaultBranch(
  repo: string,
  signal: AbortSignal | undefined,
): Promise<{ name: string; sha: string } | undefined> {
  throwIfAborted(signal);
  const out = await reviewGit(
    repo,
    [
      "for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)",
      "refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master",
    ],
    signal ? { signal } : {},
  );
  const found = new Map<string, { sha: string; symref: string }>();
  for (const line of out.stdout.split("\n")) {
    const [ref, sha, symref = ""] = line.replace(/\r$/, "").split("\0");
    if (ref && sha && HEX_40.test(sha)) found.set(ref, { sha, symref });
  }
  for (const ref of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) {
    const hit = found.get(ref);
    if (hit) return { name: shortRef(hit.symref || ref), sha: hit.sha };
  }
  return undefined;
}

/** MB: the merge base of two commits, or `undefined` when they share no history (exit 1). */
export async function mergeBase(
  repo: string,
  a: string,
  b: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  throwIfAborted(signal);
  const out = await reviewGit(repo, ["merge-base", a, b], { allowFail: true, ...(signal ? { signal } : {}) });
  const sha = out.stdout.trim();
  if (out.code === 1) return undefined;
  if (out.code !== 0 || !HEX_40.test(sha)) {
    throw new HadesConfigError("could not find the merge base of the two commits");
  }
  return sha;
}

/**
 * LOG: commits for `revs` (full SHAs or ranges of them, or a ref name git itself printed), newest
 * first. `-z` ends each record with NUL, so the output is `sha NUL parents NUL subject NUL` in
 * a row; subjects and parents hold no NUL.
 */
export async function readLog(
  repo: string,
  extra: readonly string[],
  rev: string,
  maxCount: number,
  signal?: AbortSignal,
): Promise<LogRecord[]> {
  throwIfAborted(signal);
  const out = await reviewGit(
    repo,
    [
      "log", "-z", "--no-color", "--no-show-signature", "--format=%H%x00%P%x00%s", `--max-count=${maxCount}`,
      ...extra, "--end-of-options", rev,
    ],
    signal ? { signal } : {},
  );
  const tokens = out.stdout.split("\0");
  if (tokens.length % 3 === 1 && tokens[tokens.length - 1] === "") tokens.pop();
  if (tokens.length % 3 !== 0) throw new JudgmentParseError("could not read the git log");
  const records: LogRecord[] = [];
  for (let i = 0; i < tokens.length; i += 3) {
    const sha = tokens[i]!.replace(/^\n/, "");
    if (!HEX_40.test(sha)) throw new JudgmentParseError("could not read the git log");
    records.push({
      sha,
      parents: tokens[i + 1]!.split(" ").filter((p) => p !== ""),
      subject: tokens[i + 2]!,
    });
  }
  return records;
}

/** TREE: every path of a commit's tree, one `ls-tree` call. */
export async function readTree(repo: string, commit: string, signal?: AbortSignal): Promise<string[]> {
  throwIfAborted(signal);
  const out = await reviewGit(
    repo,
    ["ls-tree", "-r", "-z", "--name-only", commit],
    signal ? { signal } : {},
  );
  return out.stdout.split("\0").filter((p) => p !== "");
}

/**
 * DIFF between a Base side and a New side (a commit, or the working tree when `newSide` is
 * absent, or the index with `cached`). Secret files are dropped from the raw records before
 * anything is parsed.
 */
export async function readDiff(
  repo: string,
  base: string,
  newSide: string | undefined,
  opts: { cached?: boolean; indexFile?: string; signal?: AbortSignal } = {},
): Promise<DiffFile[]> {
  throwIfAborted(opts.signal);
  const out = await reviewGit(
    repo,
    [
      ...DIFF_CONFIG, "diff", ...DIFF_FLAGS, ...(opts.cached ? ["--cached"] : []),
      base, ...(newSide === undefined ? [] : [newSide]), "--",
    ],
    {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.indexFile ? { indexFile: opts.indexFile } : {}),
    },
  );
  return buildDiffFiles(markSecretRecords(splitCombinedDiff(out.stdout)));
}

function listed(records: LogRecord[]): { commits: CommitEntry[]; moreCommits: boolean } {
  return {
    commits: records.slice(0, MAX_COMMITS).map(({ sha, subject }) => ({ sha, subject })),
    moreCommits: records.length > MAX_COMMITS,
  };
}

interface Parts {
  target: ResolvedTarget;
  files: DiffFile[];
  commits?: { commits: CommitEntry[]; moreCommits: boolean };
  treeFiles?: string[];
  historyAt?: string | undefined;
  warnings?: string[];
}

function assemble(parts: Parts): TargetRead {
  const result: TargetRead = {
    target: parts.target,
    files: parts.files,
    commits: parts.commits?.commits ?? [],
    moreCommits: parts.commits?.moreCommits ?? false,
    treeFiles: parts.treeFiles ?? [],
    warnings: parts.warnings ?? [],
    empty: parts.files.length === 0,
  };
  if (parts.historyAt !== undefined) result.historyAt = parts.historyAt;
  return result;
}

/**
 * Resolve a Target to its Base and New sides, read its diff and commits list, in the fixed number
 * of git calls of the design (Requirement 3, 4.9): uncommitted 3 (2 with no commits), staged 2
 * (1), commit 4, range 5, branch 6, unpushed 6, pushed 4. A `pr` Target is read by
 * `readPullRequest`. User-given strings reach git only in `resolveCommit`, after the
 * end-of-options marker; every other call uses full SHAs or ref names that git printed.
 */
export async function readTarget(
  repo: ValidatedRepo,
  input: TargetInput,
  opts: ReadTargetOptions = {},
): Promise<TargetRead> {
  const { signal } = opts;
  const root = repo.repo;
  throwIfAborted(signal);

  switch (input.kind) {
    case "uncommitted": {
      const base = repo.baseSha ?? EMPTY_TREE;
      const named = (opts.files ?? []).map((p) => normalizeTargetFile("", p));
      const { files, warnings } = await withIndexCopy(root, async (indexFile) => {
        const tracked = await readDiff(root, base, undefined, {
          ...(indexFile ? { indexFile } : {}),
          ...(signal ? { signal } : {}),
        });
        // UNTR: untracked files that are not ignored, listed on the index copy.
        const listing = await reviewGit(
          root,
          ["ls-files", "-z", "--others", "--exclude-standard"],
          { ...(indexFile ? { indexFile } : {}), ...(signal ? { signal } : {}) },
        );
        const untracked = await readUntracked(
          root,
          listing.stdout.split("\0").filter((p) => p !== ""),
          { named, ...(signal ? { signal } : {}) },
        );
        return { files: [...tracked, ...untracked.files], warnings: untracked.warnings };
      });
      const treeFiles = repo.baseSha ? await readTree(root, repo.baseSha, signal) : [];
      return assemble({
        target: { kind: "uncommitted", baseSide: base, newSide: "working-tree" },
        files, treeFiles, historyAt: repo.baseSha, warnings,
      });
    }

    case "staged": {
      const base = repo.baseSha ?? EMPTY_TREE;
      const files = await withIndexCopy(root, (indexFile) =>
        readDiff(root, base, undefined, {
          cached: true,
          ...(indexFile ? { indexFile } : {}),
          ...(signal ? { signal } : {}),
        }),
      );
      const treeFiles = repo.baseSha ? await readTree(root, repo.baseSha, signal) : [];
      return assemble({
        target: { kind: "staged", baseSide: base, newSide: "index" },
        files, treeFiles, historyAt: repo.baseSha,
      });
    }

    case "commit": {
      const sha = await resolveCommit(root, "rev", checkField("rev", input.rev), signal);
      const [record] = await readLog(root, [], sha, 1, signal);
      if (!record) throw new HadesConfigError("rev does not resolve to a commit in this Repo");
      const parent = record.parents[0];
      // A shallow boundary lists no parents but is not a root: never diff it against EMPTY_TREE.
      if (parent === undefined && repo.shallow) {
        throw new HadesConfigError("rev is a shallow boundary commit: deepen the clone to review it");
      }
      const base = parent ?? EMPTY_TREE;
      const files = await readDiff(root, base, sha, signal ? { signal } : {});
      const treeFiles = await readTree(root, sha, signal);
      const target: ResolvedTarget = { kind: "commit", baseSide: base, newSide: sha };
      if (record.parents.length > 1) target.mergeCommit = true;
      return assemble({
        target, files, treeFiles, historyAt: parent, commits: listed([record]),
        warnings: record.parents.length > 1 ? ["merge commit: diffed against its first parent"] : [],
      });
    }

    case "range": {
      const from = await resolveCommit(root, "from", checkField("from", input.from), signal);
      const to = await resolveCommit(root, "to", checkField("to", input.to), signal);
      const commits = listed(await readLog(root, [], `${from}..${to}`, MAX_COMMITS + 1, signal));
      const files = await readDiff(root, from, to, signal ? { signal } : {});
      const treeFiles = await readTree(root, to, signal);
      return assemble({
        target: { kind: "range", baseSide: from, newSide: to },
        files, commits, treeFiles, historyAt: from,
      });
    }

    case "branch": {
      const branchName = checkField("branch", input.branch);
      const branch = await resolveCommit(root, "branch", branchName, signal);
      let baseSha: string;
      let baseName: string;
      if (input.base !== undefined) {
        baseName = checkField("base", input.base);
        baseSha = await resolveCommit(root, "base", baseName, signal);
      } else {
        const def = await defaultBranch(root, signal);
        if (!def) {
          throw new HadesConfigError("there is no default branch (origin/HEAD, main or master): give base");
        }
        baseName = def.name;
        baseSha = def.sha;
      }
      const mb = await mergeBase(root, baseSha, branch, signal);
      if (mb === undefined) {
        throw new HadesConfigError(`${baseName} and ${branchName} have no common history`);
      }
      const commits = listed(await readLog(root, [], `${mb}..${branch}`, MAX_COMMITS + 1, signal));
      const files = await readDiff(root, mb, branch, signal ? { signal } : {});
      const treeFiles = await readTree(root, branch, signal);
      return assemble({
        target: { kind: "branch", baseSide: mb, newSide: branch, baseRef: baseName },
        files, commits, treeFiles, historyAt: mb,
      });
    }

    case "unpushed": {
      const head = repo.baseSha;
      if (head === undefined) throw new HadesConfigError("the Repo has no commits yet, so nothing is unpushed");
      // UP: the Upstream of the current branch; it fails for no Upstream and for a detached HEAD.
      throwIfAborted(signal);
      const up = await reviewGit(
        root,
        ["rev-parse", "--symbolic-full-name", "--verify", "--quiet", "@{u}"],
        { allowFail: true, ...(signal ? { signal } : {}) },
      );
      const upstream = up.code === 0 ? up.stdout.trim() : "";
      let baseSha: string;
      let baseName: string;
      let fallback = false;
      if (upstream !== "") {
        baseName = shortRef(upstream);
        baseSha = await resolveCommit(root, "upstream", upstream, signal);
      } else {
        const def = await defaultBranch(root, signal);
        if (!def) {
          throw new HadesConfigError("there is no upstream or default branch to compare with");
        }
        baseName = def.name;
        baseSha = def.sha;
        fallback = true;
      }
      const mb = await mergeBase(root, baseSha, head, signal);
      if (mb === undefined) {
        throw new HadesConfigError(`${baseName} and the current branch have no common history`);
      }
      const commits = listed(await readLog(root, [], `${baseSha}..${head}`, MAX_COMMITS + 1, signal));
      const files = await readDiff(root, mb, head, signal ? { signal } : {});
      const treeFiles = await readTree(root, head, signal);
      const target: ResolvedTarget = { kind: "unpushed", baseSide: mb, newSide: head, baseRef: baseName };
      if (fallback) target.fallback = "default-branch";
      return assemble({
        target, files, commits, treeFiles, historyAt: mb,
        warnings: fallback ? [`no upstream: compared with the default branch ${baseName}`] : [],
      });
    }

    case "pushed": {
      const count = input.count ?? PUSHED_DEFAULT;
      if (!Number.isInteger(count) || count < 1 || count > PUSHED_MAX) {
        throw new HadesConfigError(`count must be an integer from 1 to ${PUSHED_MAX}`);
      }
      throwIfAborted(signal);
      const up = await reviewGit(
        root,
        ["rev-parse", "--symbolic-full-name", "--verify", "--quiet", "@{u}"],
        { allowFail: true, ...(signal ? { signal } : {}) },
      );
      const upstream = up.code === 0 ? up.stdout.trim() : "";
      if (upstream === "") {
        throw new HadesConfigError("the current branch has no upstream, so there is nothing pushed to look at");
      }
      const chain = await readLog(root, ["--first-parent"], upstream, count + 1, signal);
      const tip = chain[0];
      if (!tip) throw new HadesConfigError("the upstream has no commits");
      // count + 1 commits back means the last one is the Base side; fewer means the history starts inside the window.
      const baseCommit = chain.length === count + 1 ? chain[count]!.sha : undefined;
      // Without a Base side the history starts inside the window: only a non-shallow
      // repo proves a true beginning; a shallow boundary must not read as a root.
      if (baseCommit === undefined && repo.shallow) {
        throw new HadesConfigError("the upstream history is truncated by a shallow clone: deepen the clone to review it");
      }
      const files = await readDiff(root, baseCommit ?? EMPTY_TREE, tip.sha, signal ? { signal } : {});
      const treeFiles = await readTree(root, tip.sha, signal);
      return assemble({
        target: {
          kind: "pushed", baseSide: baseCommit ?? EMPTY_TREE, newSide: tip.sha, baseRef: shortRef(upstream),
        },
        files, treeFiles, historyAt: baseCommit,
        commits: listed(chain.slice(0, count)),
        warnings: [
          `${shortRef(upstream)} (${tip.sha}) is the local copy of the remote branch and may be behind it: Hades never fetches`,
        ],
      });
    }

    case "pr":
      throw new HadesConfigError("a pull request Target is read with readPullRequest");
  }
}
