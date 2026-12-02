import { makeSecretFileMatcher } from "../classify/files.js";
import { HadesAbortError, HadesConfigError } from "../errors.js";
import { existingCommits } from "../git/verify-shas.js";
import type {
  GitHost,
  HostPullDetails,
  HostPullFile,
  HostResult,
  ParsedRemote,
  RemoteTarget,
} from "../hosts/types.js";
import type { ValidatedRepo } from "../repo/validate.js";
import {
  JudgmentParseError,
  parseHunksDetailed,
  type DiffFile,
  type FileStatus,
} from "./diff-parse.js";
import { MAX_COMMITS, mergeBase, readDiff, readLog, readTree } from "./targets.js";
import type { CommitEntry, ResolvedTarget } from "./types.js";

const PAGE_SIZE = 100;
/** The pull request itself plus up to 30 file pages: at most 31 requests (Requirement 6.7). */
export const MAX_PULL_FILE_PAGES = 30;

export interface PullTarget {
  details: HostPullDetails;
  diffSource: "local" | "host";
  target: ResolvedTarget;
  files: DiffFile[];
  commits: CommitEntry[];
  moreCommits: boolean;
  treeFiles: string[];
  /** `base.sha` when it is in the local Repo; absent otherwise (history context is omitted). */
  historyAt?: string;
  headLocal: boolean;
  warnings: string[];
  incomplete: boolean;
}

export interface ReadPullRequestOptions {
  signal?: AbortSignal;
  /** The Repo's Remote target, for the link check and to tell Host mode from Local-only mode. */
  remote: ParsedRemote;
}

const NOT_SUPPORTED =
  "pull requests need a remote on a supported git host (GitHub or GitHub Enterprise in this build)";
const NOT_THIS_REPO = "the link is not a pull request of this repo";

/**
 * Requirement 3.8: accept a link only when it is `<webUrl>/<owner>/<repo>/pull/<n>` of the Repo's
 * own host and project: same origin, that exact path (optional trailing `/`), no query, fragment,
 * user or password. Every other link is the same error, which never repeats the link.
 */
export function pullNumberFromUrl(url: string, remote: RemoteTarget): number {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HadesConfigError(NOT_THIS_REPO);
  }
  const web = new URL(remote.webUrl);
  const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]{0,8})\/?$/.exec(parsed.pathname);
  if (
    parsed.origin.toLowerCase() !== web.origin.toLowerCase() ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    match === null ||
    `${match[1]}/${match[2]}`.toLowerCase() !== remote.project.toLowerCase()
  ) {
    throw new HadesConfigError(NOT_THIS_REPO);
  }
  return Number(match[3]);
}

/** A failed host answer as a tool error that names the adapter (Requirement 6.9). */
function hostFailure(
  host: GitHost,
  what: string,
  result: Exclude<HostResult<unknown>, { ok: true }>,
  signal: AbortSignal | undefined,
): HadesConfigError | HadesAbortError {
  if (signal?.aborted) return new HadesAbortError();
  if (result.kind === "not-found") {
    return new HadesConfigError(`${host.name}: ${what} was not found, or the token cannot read it`);
  }
  if (result.kind === "rate-limited") {
    return new HadesConfigError(
      `${host.name}: rate limit reached${result.resetAt ? ` until ${result.resetAt}` : ""}`,
    );
  }
  return new HadesConfigError(`${host.name}: ${result.message}`);
}

const STATUS: Record<HostPullFile["status"], FileStatus> = {
  added: "added",
  removed: "deleted",
  modified: "modified",
  changed: "modified",
  unchanged: "modified",
  renamed: "renamed",
  copied: "copied",
};

/** One host file as a `DiffFile`: hunks from `patch`; no `patch` means `patchMissing`. */
function hostFile(file: HostPullFile, isSecret: (p: string) => boolean, state: { unreadable: number }): DiffFile {
  const out: DiffFile = {
    path: file.path,
    status: STATUS[file.status],
    additions: file.additions,
    deletions: file.deletions,
    hunks: [],
  };
  if (file.previousPath !== undefined) out.previousPath = file.previousPath;
  if (isSecret(file.path) || (file.previousPath !== undefined && isSecret(file.previousPath))) {
    out.secretOmitted = true;
    return out;
  }
  if (file.patch === undefined || file.patch === "") {
    if (file.patch === undefined) out.patchMissing = true;
    return out;
  }
  try {
    const { hunks, crlf } = parseHunksDetailed(file.patch);
    out.hunks = hunks;
    if (crlf) out.crlf = true;
  } catch (error) {
    if (!(error instanceof JudgmentParseError)) throw error;
    out.patchMissing = true;
    state.unreadable += 1;
  }
  return out;
}

/**
 * The pull request Target (Requirement 6). `number` is the pull request number, or `url` a link
 * to it (exactly one). Steps: link check; Host mode check; `host.pull` (1 request);
 * `existingCommits` for base and head (1 git call); both local: the diff from the merge base to
 * the head with local git (MB, LOG, DIFF, TREE); otherwise the files list from the host, page by
 * page, at most 30 pages (the pull request reads share a cap of 31 requests, separate from the
 * history budget). A failure or rate limit on page k > 1 keeps pages 1 to k-1 with a warning and
 * `incomplete: true`; on page 1 it is an error because nothing was read.
 */
export async function readPullRequest(
  repo: ValidatedRepo,
  host: GitHost | null,
  input: { number?: number; url?: string },
  opts: ReadPullRequestOptions,
): Promise<PullTarget> {
  const { signal, remote } = opts;
  if (host === null || remote.kind === "local") throw new HadesConfigError(NOT_SUPPORTED);
  if ((input.number === undefined) === (input.url === undefined)) {
    throw new HadesConfigError("a pull request Target needs exactly one of number or url");
  }
  const number =
    input.number !== undefined ? input.number : pullNumberFromUrl(input.url as string, remote);
  if (!Number.isInteger(number) || number < 1) {
    throw new HadesConfigError("number must be a positive integer");
  }
  if (signal?.aborted) throw new HadesAbortError();

  const pulled = await host.pull(number, signal ? { signal } : {});
  if (!pulled.ok) throw hostFailure(host, `pull request #${number}`, pulled, signal);
  const details = pulled.data;

  const local = await existingCommits(repo.repo, [details.base.sha, details.head.sha]);
  const baseLocal = local.has(details.base.sha);
  const headLocal = local.has(details.head.sha);
  const warnings: string[] = [];
  if (!baseLocal) {
    warnings.push(
      "the pull request's base commit is not in the local Repo: history context is omitted; fetching the base branch gives history context",
    );
  }

  if (baseLocal && headLocal) {
    const mb = await mergeBase(repo.repo, details.base.sha, details.head.sha, signal);
    if (mb === undefined) {
      throw new HadesConfigError("the pull request's base and head have no common history");
    }
    const log = await readLog(repo.repo, [], `${mb}..${details.head.sha}`, MAX_COMMITS + 1, signal);
    const files = await readDiff(repo.repo, mb, details.head.sha, signal ? { signal } : {});
    const treeFiles = await readTree(repo.repo, details.head.sha, signal);
    return {
      details,
      diffSource: "local",
      target: { kind: "pr", baseSide: mb, newSide: details.head.sha, pr: number },
      files,
      commits: log.slice(0, MAX_COMMITS).map(({ sha, subject }) => ({ sha, subject })),
      moreCommits: log.length > MAX_COMMITS,
      treeFiles,
      historyAt: details.base.sha,
      headLocal: true,
      warnings,
      incomplete: false,
    };
  }

  if (!headLocal) {
    warnings.push(
      "the pull request's head commit is not in the local Repo: its own commits cannot be cited; fetching the pull request's head gives a local diff",
    );
  }

  const isSecret = makeSecretFileMatcher();
  const hostFiles: HostPullFile[] = [];
  const hostWarnings = new Set<string>();
  let incomplete = false;
  // 1 (pull) + file pages must stay within 31 requests; a final alignment check uses one more when budget allows.
  let hostCalls = 1;
  for (let page = 1; page <= MAX_PULL_FILE_PAGES; page += 1) {
    if (signal?.aborted) throw new HadesAbortError();
    const result = await host.pullFilesPage(number, page, signal ? { signal } : {});
    hostCalls += 1;
    if (!result.ok) {
      const failure = hostFailure(host, `the files of pull request #${number}`, result, signal);
      if (failure instanceof HadesAbortError || page === 1) throw failure;
      hostWarnings.add(`files after page ${page - 1} of the pull request were not read: ${failure.message}`);
      incomplete = true;
      break;
    }
    hostFiles.push(...result.data);
    if (result.data.length < PAGE_SIZE) break;
    if (page === MAX_PULL_FILE_PAGES) {
      hostWarnings.add(
        `files after page ${MAX_PULL_FILE_PAGES} of the pull request were not read (limit of ${MAX_PULL_FILE_PAGES} pages)`,
      );
      incomplete = true;
    }
  }
  if (hostCalls <= MAX_PULL_FILE_PAGES) {
    if (signal?.aborted) throw new HadesAbortError();
    const rechecked = await host.pull(number, signal ? { signal } : {});
    if (!rechecked.ok) {
      const failure = hostFailure(host, `pull request #${number}`, rechecked, signal);
      if (failure instanceof HadesAbortError) throw failure;
      hostWarnings.add(`the pull request could not be re-read to confirm it did not change: ${failure.message}`);
      incomplete = true;
    } else if (rechecked.data.base.sha !== details.base.sha || rechecked.data.head.sha !== details.head.sha) {
      throw new HadesConfigError("the pull request changed while its files were read; call judge again");
    }
  }
  const state = { unreadable: 0 };
  const files = hostFiles.map((f) => hostFile(f, isSecret, state));
  if (state.unreadable > 0) {
    // A patch the parser could not read: the file is listed without a diff and the brief says so.
    hostWarnings.add(`${state.unreadable} ${state.unreadable === 1 ? "file has" : "files have"} no diff shown: the patch could not be read`);
    incomplete = true;
  }

  const treeCommit = baseLocal ? details.base.sha : repo.baseSha;
  const treeFiles = treeCommit ? await readTree(repo.repo, treeCommit, signal) : [];
  const result: PullTarget = {
    details,
    diffSource: "host",
    target: { kind: "pr", baseSide: details.base.sha, newSide: details.head.sha, pr: number },
    files,
    commits: [],
    moreCommits: false,
    treeFiles,
    headLocal,
    warnings: [...warnings, ...hostWarnings],
    incomplete,
  };
  if (baseLocal) result.historyAt = details.base.sha;
  return result;
}
