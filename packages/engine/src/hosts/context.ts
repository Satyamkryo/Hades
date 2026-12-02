import { closingIssueNumbers } from "../history/closing-issues.js";
import type { HistoryCommit } from "../ask/types.js";
import type { HistoryCache } from "../cache/store.js";
import type { GitHost, HostIssue, HostPull, HostResult, HostReviewComment } from "./types.js";

export interface CommitContext {
  pr?: HostPull;
  /** Review comments of the chosen PR, oldest first (then by id). */
  reviewComments: HostReviewComment[];
  issues: HostIssue[];
  /** False when cut short by the budget, a rate limit or an error. */
  complete: boolean;
}

export interface GatherContextOptions {
  maxRequests: number;
  ttlMs: number;
  now: () => number;
}

export interface GatherContextResult {
  byCommit: Map<string, CommitContext>;
  requests: number;
  rateLimited: boolean;
  /** When the rate limit ends (ISO time), set whenever `rateLimited` is true. */
  resetAt?: string;
  warnings: string[];
}

const MAX_ISSUES_PER_COMMIT = 3;
/**
 * Answers got with a token are cached under this prefix, so an anonymous `not-found`
 * (a private repo looks missing) never hides what a later token can read.
 */
const AUTH_PREFIX = "auth:";
/** Cache `state` key prefix remembering a rate limit across Questions, one per host. */
const RATE_LIMIT_UNTIL_PREFIX = "host-rate-limited-until:";
function isHostResult(value: unknown): value is HostResult<never> {
  return (
    typeof value === "object" &&
    value !== null &&
    "ok" in value &&
    ((value as { ok: unknown }).ok === true || (value as { ok: unknown }).ok === false)
  );
}

/** Chosen PR: merged first, then the lowest number. */
function choosePull(pulls: HostPull[]): HostPull | undefined {
  return [...pulls].sort(
    (a, b) => Number(b.merged) - Number(a.merged) || a.number - b.number,
  )[0];
}

/**
 * Warning for a run the request budget cut short, or undefined when no commit lost anything:
 * "N commits have no <host> context; M more are missing review comments". A part whose count
 * is zero is left out; "more" appears only after an earlier part.
 */
export function budgetWarning(
  hostName: string,
  counts: { noContext: number; missingReviews: number; missingIssues: number },
): string | undefined {
  const parts: string[] = [];
  const plural = (n: number): string => (n === 1 ? "commit" : "commits");
  const verb = (n: number): string => (n === 1 ? "is" : "are");
  if (counts.noContext > 0) {
    const n = counts.noContext;
    parts.push(`${n} ${plural(n)} ${n === 1 ? "has" : "have"} no ${hostName} context`);
  }
  const missing = (n: number, what: string): void => {
    if (n === 0) return;
    parts.push(
      parts.length > 0 ? `${n} more ${verb(n)} missing ${what}` : `${n} ${plural(n)} ${verb(n)} missing ${what}`,
    );
  };
  missing(counts.missingReviews, "review comments");
  missing(counts.missingIssues, "linked issues");
  return parts.length === 0 ? undefined : `${hostName} request budget reached; ${parts.join("; ")}`;
}

function emptyContext(): CommitContext {
  return { reviewComments: [], issues: [], complete: false };
}

function byDateThenId(a: HostReviewComment, b: HostReviewComment): number {
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id - b.id;
}

/** What one PR's review comments turned out to be in this Question. */
type ReviewOutcome = { state: "ok"; comments: HostReviewComment[] } | { state: "unreached" } | { state: "failed" };

/**
 * Fetch PR, issue and review-comment context for history commits, in budget order: commits
 * found by blame or the symbol log first (newest first), then the rest (newest first).
 * `commits` must already be newest-first (mergeHistory order). Requests run in sequence so
 * the budget order is exact; cache hits are free.
 *
 * Pass 1 reads each commit's PRs and up to 3 linked issues. Pass 2 reads the review comments
 * of each chosen PR (one request per PR), so they spend the budget last.
 */
export async function gatherContext(
  commits: HistoryCommit[],
  host: GitHost,
  cache: HistoryCache,
  opts: GatherContextOptions,
): Promise<GatherContextResult> {
  const byCommit = new Map<string, CommitContext>();
  const warnings: string[] = [];
  const seenErrors = new Set<string>();
  const scope = { host: host.host, project: host.project };
  const prefix = host.authenticated === true ? AUTH_PREFIX : "";
  const pullsKey = (sha: string): string => `${prefix}pulls:${sha}`;
  const issueKey = (n: number): string => `${prefix}issue:${n}`;
  const reviewsKey = (n: number): string => `${prefix}reviews:${n}`;
  const rateLimitKey = `${RATE_LIMIT_UNTIL_PREFIX}${host.host}`;
  let requests = 0;
  let rateLimited = false;
  let rateLimitReset: string | undefined;
  let outOfBudget = false;
  // Commits the budget or a rate limit cut short, kept apart because they miss different things:
  // no PR lookup at all, a PR found but its review comments missing, a PR found but linked
  // issues missing.
  const noContext = new Set<string>();
  const missingReviews = new Set<string>();
  const missingIssues = new Set<string>();

  const warnError = (message: string): void => {
    if (!seenErrors.has(message)) {
      seenErrors.add(message);
      warnings.push(`${host.name} request failed: ${message}`);
    }
  };
  const rememberRateLimit = (resetAt: string | undefined): void => {
    rateLimited = true;
    rateLimitReset = resetAt ?? new Date(opts.now() + 60_000).toISOString();
    cache.putState(rateLimitKey, rateLimitReset);
  };
  const canRequest = (): boolean => !outOfBudget && !rateLimited && requests < opts.maxRequests;
  const cachedHost = (key: string): unknown => cache.getHost(scope, key, opts.now(), opts.ttlMs);
  const remember = (key: string, result: HostResult<unknown>): void => {
    if (result.ok || result.kind === "not-found") {
      cache.putHost(scope, key, result, opts.now());
    }
  };

  // A remembered rate limit skips network requests (cache hits still work)
  // until it passes, with the same warning as a fresh one.
  const rememberedUntil = cache.getState(rateLimitKey);
  if (rememberedUntil !== undefined) {
    if (Number.isFinite(Date.parse(rememberedUntil)) && opts.now() < Date.parse(rememberedUntil)) {
      rateLimited = true;
      rateLimitReset = rememberedUntil;
    }
  }

  const ordered = [
    ...commits.filter((c) => c.foundBy.includes("blame") || c.foundBy.includes("symbol-log")),
    ...commits.filter((c) => !c.foundBy.includes("blame") && !c.foundBy.includes("symbol-log")),
  ];

  /** Cached pulls, or whether a network request would be needed. */
  const cachedPulls = (
    sha: string,
  ): { state: "hit"; pulls: HostPull[] } | { state: "not-found" } | { state: "miss" } => {
    const cached = cachedHost(pullsKey(sha));
    if (isHostResult(cached)) {
      return cached.ok
        ? { state: "hit", pulls: cached.data as HostPull[] }
        : { state: "not-found" };
    }
    return { state: "miss" };
  };

  const fetchPulls = async (sha: string): Promise<HostResult<HostPull[]> | "unreached"> => {
    const hit = cachedPulls(sha);
    if (hit.state === "hit") {
      return { ok: true, data: hit.pulls };
    }
    if (hit.state === "not-found") {
      return { ok: false, kind: "not-found" };
    }
    if (!canRequest()) {
      return "unreached";
    }
    requests += 1;
    const result = await host.commitPulls(sha);
    remember(pullsKey(sha), result);
    return result;
  };

  const fetchIssue = async (n: number): Promise<HostResult<HostIssue> | "unreached"> => {
    const cached = cachedHost(issueKey(n));
    if (isHostResult(cached)) {
      return cached.ok
        ? { ok: true, data: cached.data as HostIssue }
        : { ok: false, kind: "not-found" };
    }
    if (!canRequest()) {
      return "unreached";
    }
    requests += 1;
    const result = await host.issue(n);
    remember(issueKey(n), result);
    return result;
  };

  const issueNumbers = (commit: HistoryCommit, pr: HostPull | undefined): number[] =>
    closingIssueNumbers(`${commit.message}\n${pr?.body ?? ""}`).slice(0, MAX_ISSUES_PER_COMMIT);

  /** Fill cacheable issues only; never spends budget. Used after a stop. */
  const contextFromCache = (commit: HistoryCommit, pulls: HostPull[]): CommitContext => {
    const pr = choosePull(pulls);
    const issues: HostIssue[] = [];
    let complete = true;
    let missing = false;
    for (const n of issueNumbers(commit, pr)) {
      const cached = cachedHost(issueKey(n));
      if (!isHostResult(cached)) {
        complete = false;
        missing = true;
      } else if (cached.ok) {
        issues.push(cached.data as HostIssue);
      } else if (cached.kind !== "not-found") {
        complete = false;
      }
    }
    // A linked issue with no cached answer is missing; a cached not-found is an answer.
    if (missing && pr !== undefined) missingIssues.add(commit.sha);
    return { pr, reviewComments: [], issues, complete };
  };

  // Pass 1: PRs and linked issues.
  for (const commit of ordered) {
    if (outOfBudget || rateLimited) {
      const hit = cachedPulls(commit.sha);
      if (hit.state === "miss") {
        noContext.add(commit.sha);
        byCommit.set(commit.sha, emptyContext());
      } else {
        byCommit.set(commit.sha, contextFromCache(commit, hit.state === "hit" ? hit.pulls : []));
      }
      continue;
    }
    const pullsResult = await fetchPulls(commit.sha);
    if (pullsResult === "unreached") {
      outOfBudget = true;
      noContext.add(commit.sha);
      byCommit.set(commit.sha, emptyContext());
      continue;
    }
    if (!pullsResult.ok && pullsResult.kind !== "not-found") {
      if (pullsResult.kind === "rate-limited") {
        rememberRateLimit(pullsResult.resetAt);
        noContext.add(commit.sha);
        byCommit.set(commit.sha, emptyContext());
        continue;
      }
      warnError(pullsResult.message);
      byCommit.set(commit.sha, emptyContext());
      continue;
    }
    // A 404 means no PRs, not missing context: issues still come from the message.
    const pr = pullsResult.ok ? choosePull(pullsResult.data) : undefined;
    const issues: HostIssue[] = [];
    let complete = true;
    let stopped: "budget" | "rate-limit" | undefined;
    for (const n of issueNumbers(commit, pr)) {
      const issue = await fetchIssue(n);
      if (issue === "unreached") {
        complete = false;
        stopped = rateLimited ? "rate-limit" : "budget";
        continue;
      }
      if (!issue.ok) {
        if (issue.kind === "rate-limited") {
          rememberRateLimit(issue.resetAt);
          complete = false;
          stopped = "rate-limit";
          continue;
        }
        if (issue.kind === "error") {
          warnError(issue.message);
          complete = false;
          break;
        }
        continue;
      }
      issues.push(issue.data);
    }
    if (!complete && stopped === "budget") {
      outOfBudget = true;
    }
    if (!complete && stopped !== undefined) {
      (pr !== undefined ? missingIssues : noContext).add(commit.sha);
    }
    byCommit.set(commit.sha, { pr, reviewComments: [], issues, complete });
  }

  // Pass 2: review comments of each chosen PR, last in the budget. One request per PR number
  // in this Question: a second commit with the same PR reuses the answer.
  const reviewsByPr = new Map<number, ReviewOutcome>();
  const readReviews = async (pr: number): Promise<ReviewOutcome> => {
    const known = reviewsByPr.get(pr);
    if (known !== undefined) return known;
    const outcome = await loadReviews(pr);
    reviewsByPr.set(pr, outcome);
    return outcome;
  };
  const loadReviews = async (pr: number): Promise<ReviewOutcome> => {
    const cached = cachedHost(reviewsKey(pr));
    if (isHostResult(cached)) {
      return {
        state: "ok",
        comments: cached.ok ? [...(cached.data as HostReviewComment[])].sort(byDateThenId) : [],
      };
    }
    if (!canRequest()) {
      outOfBudget = outOfBudget || (!rateLimited && requests >= opts.maxRequests);
      return { state: "unreached" };
    }
    requests += 1;
    const result = await host.reviewComments(pr);
    remember(reviewsKey(pr), result);
    if (result.ok) return { state: "ok", comments: [...result.data].sort(byDateThenId) };
    if (result.kind === "not-found") return { state: "ok", comments: [] };
    if (result.kind === "rate-limited") {
      rememberRateLimit(result.resetAt);
      return { state: "unreached" };
    }
    warnError(result.message);
    return { state: "failed" };
  };
  for (const commit of ordered) {
    const ctx = byCommit.get(commit.sha);
    if (ctx?.pr === undefined) continue;
    const outcome = await readReviews(ctx.pr.number);
    if (outcome.state === "ok") {
      ctx.reviewComments = outcome.comments;
    } else {
      ctx.complete = false;
      if (outcome.state === "unreached") missingReviews.add(commit.sha);
    }
  }

  if (rateLimited) {
    warnings.push(
      rateLimitReset === undefined
        ? `${host.name} rate limit reached`
        : `${host.name} rate limit reached (resets at ${rateLimitReset})`,
    );
  } else if (outOfBudget) {
    // Each commit is counted once, under the first of: no context, missing reviews, missing issues.
    const text = budgetWarning(host.name, {
      noContext: noContext.size,
      missingReviews: [...missingReviews].filter((sha) => !noContext.has(sha)).length,
      missingIssues: [...missingIssues].filter(
        (sha) => !noContext.has(sha) && !missingReviews.has(sha),
      ).length,
    });
    if (text !== undefined) warnings.push(text);
  }
  return {
    byCommit,
    requests,
    rateLimited,
    ...(rateLimited && rateLimitReset !== undefined ? { resetAt: rateLimitReset } : {}),
    warnings,
  };
}
