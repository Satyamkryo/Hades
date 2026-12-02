import { HadesConfigError } from "../errors.js";
import { defaultHadesHome } from "../home/layout.js";
import { redact } from "../report/redact.js";
import { existingCommits } from "../git/verify-shas.js";
import { validateRepo } from "../repo/validate.js";
import { openCache, type HistoryCache, type CommitMeta } from "../cache/store.js";
import { buildEchoes } from "../echo/build.js";
import type { CommitContext } from "../hosts/context.js";
import { gatherContext } from "../hosts/context.js";
import { readHostSettings, type HostSettings } from "../hosts/config.js";
import { createHost } from "../hosts/create.js";
import { readRemoteTarget } from "../hosts/remote.js";
import type { GitHost } from "../hosts/types.js";
import type { LlmClient } from "../llm/types.js";
import {
  readBlame,
  readCacheKey,
  readFileLog,
  readMissingCommits,
  readSymbolLog,
} from "./git-reads.js";
import { mergeHistory } from "./merge.js";
import { normalizeTargetFile, resolveAskOptions } from "./options.js";
import type { AskHistoryOptions } from "./options.js";
import type { ParsedLogCommit } from "./parse-log.js";
import type { BlameRange, HistoryAnswer, HistoryCommit } from "./types.js";

/**
 * A host-request budget shared by several `askHistory` calls (one Judgment). Calls that get it
 * spend from it, in call order, instead of from their own budget. Calls must run one after the
 * other: the counter has no lock.
 */
export interface SharedHostBudget {
  /** 30 without the repo host's token, 100 with it (`defaultHostBudgetLimit`). */
  readonly limit: number;
  /** Requests spent so far. */
  used: number;
  /** A rate limit was hit: later calls make no host requests. */
  rateLimited: boolean;
  /** When the rate limit ends (ISO time), set together with `rateLimited` when the host gave one. */
  resetAt?: string;
}

export interface HistoryDeps {
  /** Used instead of the adapter (tests). `null` turns host reads off. */
  host?: GitHost | null;
  /** Spend from this shared budget instead of a per-call one. Rejected with `maxHostRequests`. */
  hostBudget?: SharedHostBudget;
  llm?: LlmClient | null;
  llmModel?: string;
  hadesHome?: string;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export type { AskHistoryOptions };
/** Host request budget for a repo whose own host has no token, and with one. */
const HOST_BUDGET_ANONYMOUS = 30;
const HOST_BUDGET_WITH_TOKEN = 100;

/** 100 requests when `host` has a token that is set and not blank, else 30. */
export function defaultHostBudgetLimit(settings: HostSettings, host: string): number {
  return (settings.tokenFor(host)?.trim() ?? "") !== ""
    ? HOST_BUDGET_WITH_TOKEN
    : HOST_BUDGET_ANONYMOUS;
}

interface CachedCommitRead {
  commits: ParsedLogCommit[];
  warning?: string;
}

interface CachedBlameRead {
  ranges: BlameRange[];
  shas: string[];
  warning?: string;
}

function isCommitRead(value: unknown): value is CachedCommitRead {
  return typeof value === "object" && value !== null && Array.isArray((value as { commits?: unknown }).commits);
}

function isBlameRead(value: unknown): value is CachedBlameRead {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { ranges?: unknown }).ranges) &&
    Array.isArray((value as { shas?: unknown }).shas)
  );
}

function toMeta(commit: ParsedLogCommit): CommitMeta {
  return {
    sha: commit.sha,
    message: commit.message,
    author: commit.author,
    date: commit.date,
    ct: commit.committerTime,
  };
}

function fromMeta(meta: CommitMeta): ParsedLogCommit {
  return {
    sha: meta.sha,
    message: meta.message,
    author: meta.author,
    date: meta.date,
    diff: "",
    diffTruncated: false,
    foundBy: [],
    committerTime: meta.ct,
  };
}

/**
 * Answer "what does history say about this file?": the commits that touched a
 * file, line range or symbol, one echo per commit, and warnings. Read-only:
 * git and the git host are only read, and the only file written is the cache at
 * `<hadesHome>/<repo-id>/cache.db`.
 */
export async function askHistory(
  repo: string,
  file: string,
  options: AskHistoryOptions = {},
  deps: HistoryDeps = {},
): Promise<HistoryAnswer> {
  const env = deps.env ?? process.env;
  const settings = readHostSettings(env);
  const apiKey = env["HADES_LLM_API_KEY"];
  // Every Host token and the LLM key are removed from every warning and error message.
  const safe = (text: string): string =>
    [...settings.secrets(), apiKey].reduce<string>((out, secret) => redact(out, secret), text);
  try {
    const answer = await askHistoryInner(repo, file, options, deps, env, settings);
    return { ...answer, warnings: answer.warnings.map(safe) };
  } catch (error) {
    if (error instanceof Error) {
      error.message = safe(error.message);
    }
    throw error;
  }
}

async function askHistoryInner(
  repo: string,
  file: string,
  options: AskHistoryOptions,
  deps: HistoryDeps,
  env: NodeJS.ProcessEnv,
  settings: HostSettings,
): Promise<HistoryAnswer> {
  const resolved = resolveAskOptions(options);
  if (deps.hostBudget !== undefined && resolved.maxHostRequests !== undefined) {
    // One source of truth for the budget; checked before any git call.
    throw new HadesConfigError("maxHostRequests cannot be used together with a shared host budget");
  }
  const validated = await validateRepo(repo);
  const repoRoot = validated.repo;
  // `at` pins every read, cache key and the answer's `headSha` to that commit. No extra git
  // call: a SHA that is not a commit makes the log call fail with the usual git error.
  const head = resolved.at ?? validated.baseSha ?? null;
  const targetFile = normalizeTargetFile(repoRoot, file);
  const base = {
    repo: repoRoot,
    file: targetFile,
    ...(resolved.lines !== undefined ? { lines: resolved.lines } : {}),
    ...(resolved.symbol !== undefined ? { symbol: resolved.symbol } : {}),
  };

  const { cache, warning: cacheWarning } = openCache(repoRoot, {
    hadesHome: deps.hadesHome ?? defaultHadesHome(),
  });
  const warnings: string[] = [];
  if (cacheWarning !== undefined) {
    warnings.push(cacheWarning);
  }
  try {
    if (head === null) {
      return { ...base, headSha: null, host: { mode: "local" }, blame: [], commits: [], echoes: [], warnings };
    }

    const readOpts = {
      repo: repoRoot,
      file: targetFile,
      maxCommits: resolved.maxCommits,
      excerptChars: resolved.excerptChars,
      rev: head,
    };

    const fileRead = await cachedFileRead(cache, readOpts, head, "file-log");
    if (fileRead.warning !== undefined) {
      warnings.push(fileRead.warning);
    }

    let blameRanges: BlameRange[] = [];
    let blameShas: string[] = [];
    if (resolved.lines !== undefined) {
      const [start, end] = resolved.lines;
      const blameKey = readCacheKey({
        kind: "blame",
        head,
        file: targetFile,
        lines: [start, end],
        maxCommits: resolved.maxCommits,
        excerptChars: resolved.excerptChars,
      });
      let blame: CachedBlameRead;
      const cachedBlame = cache.getRead(blameKey);
      if (isBlameRead(cachedBlame)) {
        blame = cachedBlame;
      } else {
        const read = await readBlame(repoRoot, targetFile, start, end, head);
        blame = { ranges: read.ranges, shas: read.shas, warning: read.warning };
        cache.putRead(blameKey, blame);
      }
      if (blame.warning !== undefined) {
        warnings.push(blame.warning);
      }
      blameRanges = blame.ranges;
      blameShas = blame.shas;
    }

    let symbolCommits: ParsedLogCommit[] = [];
    if (resolved.symbol !== undefined) {
      const symbolKey = readCacheKey({
        kind: "symbol-log",
        head,
        file: targetFile,
        symbol: resolved.symbol,
        maxCommits: resolved.maxCommits,
        excerptChars: resolved.excerptChars,
      });
      let symbol: CachedCommitRead;
      const cachedSymbol = cache.getRead(symbolKey);
      if (isCommitRead(cachedSymbol)) {
        symbol = cachedSymbol;
      } else {
        const read = await readSymbolLog({ ...readOpts, symbol: resolved.symbol });
        symbol = { commits: read.commits, warning: read.warning };
        cache.putRead(symbolKey, symbol);
      }
      if (symbol.warning !== undefined) {
        warnings.push(symbol.warning);
      }
      symbolCommits = symbol.commits;
    }

    cache.putCommits(fileRead.commits.map(toMeta));
    cache.putCommits(symbolCommits.map(toMeta));
    const blameOnly: ParsedLogCommit[] = [];
    const uncached: string[] = [];
    for (const sha of blameShas) {
      const meta = cache.getCommit(sha);
      if (meta === undefined) {
        uncached.push(sha);
      } else {
        blameOnly.push(fromMeta(meta));
      }
    }
    if (uncached.length > 0) {
      const fetched = await readMissingCommits(repoRoot, uncached);
      cache.putCommits(fetched.map(toMeta));
      blameOnly.push(...fetched);
    }

    const commits: HistoryCommit[] = mergeHistory({
      fileLog: fileRead.commits,
      symbolLog: symbolCommits,
      blame: blameOnly,
    });

    let hostAnswer: HistoryAnswer["host"] = { mode: "local" };
    let host: GitHost | undefined;
    let contexts = new Map<string, CommitContext>();
    const target = await readRemoteTarget(repoRoot, settings.known);
    // Configuration warnings explain why an Enterprise repo is local-only, so they are shown
    // in Host mode or when the variable was set.
    if (target.kind !== "local" || (env["HADES_GITHUB_API_URL"]?.trim() ?? "") !== "") {
      warnings.push(...settings.warnings);
    }
    if (target.kind !== "local") {
      const adapter = createHost(target, settings, { timeoutMs: resolved.hostTimeoutMs });
      // A given host (or null) replaces the adapter for requests; links still come from a host.
      const reader = deps.host !== undefined ? deps.host : adapter;
      host = deps.host ?? adapter;
      const shared = deps.hostBudget;
      const budget =
        shared !== undefined
          ? shared.rateLimited
            ? 0
            : Math.max(0, shared.limit - shared.used)
          : (resolved.maxHostRequests ?? defaultHostBudgetLimit(settings, target.host));
      if (reader === null || reader === undefined || budget === 0) {
        hostAnswer = {
          mode: target.kind,
          host: target.host,
          project: target.project,
          disabled: true,
          requests: 0,
          rateLimited: false,
        };
      } else {
        const context = await gatherContext(commits, reader, cache, {
          maxRequests: budget,
          ttlMs: resolved.hostTtlMs,
          now: deps.now ?? Date.now,
        });
        contexts = context.byCommit;
        if (shared !== undefined) {
          shared.used += context.requests;
          shared.rateLimited = shared.rateLimited || context.rateLimited;
          if (context.rateLimited && context.resetAt !== undefined) shared.resetAt = context.resetAt;
        }
        hostAnswer = {
          mode: target.kind,
          host: target.host,
          project: target.project,
          requests: context.requests,
          rateLimited: context.rateLimited,
        };
        warnings.push(...context.warnings);
      }
    }
    const built = await buildEchoes(
      commits.map((commit) => ({ commit, context: contexts.get(commit.sha) })),
      host,
      cache,
      { llm: deps.llm, llmModel: deps.llmModel, env },
      { maxLlmChecks: resolved.maxLlmChecks },
    );
    warnings.push(...built.warnings);

    const existing = await existingCommits(repoRoot, [
      ...commits.map((c) => c.sha),
      ...blameRanges.map((r) => r.sha),
    ]);
    const kept = commits.filter((c) => existing.has(c.sha));
    const keptShas = new Set(kept.map((c) => c.sha));
    if (kept.length !== commits.length) {
      warnings.push(`dropped ${commits.length - kept.length} commits not found in the repo`);
    }
    return {
      ...base,
      headSha: head,
      host: hostAnswer,
      blame: blameRanges.filter((r) => existing.has(r.sha)),
      commits: kept,
      echoes: built.echoes.filter((e) => keptShas.has(e.sha)),
      warnings,
    };
  } finally {
    cache.close();
  }
}

async function cachedFileRead(
  cache: HistoryCache,
  readOpts: { repo: string; file: string; maxCommits: number; excerptChars: number; rev?: string },
  head: string,
  kind: "file-log",
): Promise<CachedCommitRead> {
  const key = readCacheKey({
    kind,
    head,
    file: readOpts.file,
    maxCommits: readOpts.maxCommits,
    excerptChars: readOpts.excerptChars,
  });
  const cached = cache.getRead(key);
  if (isCommitRead(cached)) {
    return cached;
  }
  const read = await readFileLog(readOpts);
  const value: CachedCommitRead = { commits: read.commits, warning: read.warning };
  cache.putRead(key, value);
  return value;
}
