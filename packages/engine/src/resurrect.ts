import { throwIfAborted } from "./abort.js";
import {
  resolveOptions,
  type ProgressEvent,
  type ResolvedOptions,
  type ResurrectDeps,
  type ResurrectOptions,
} from "./config.js";
import { HadesAbortError, HadesConfigError } from "./errors.js";
import { isRuleMatched, selectCandidates } from "./history/candidates.js";
import { makeNonCodeMatcher, makeTestFileMatcher, selectFiles } from "./classify/files.js";
import { resolveShas } from "./history/choose.js";
import { readFilesForCommits } from "./history/commit-files.js";
import { changedFiles, diffSummary } from "./history/fix-diff.js";
import { scanCommits } from "./history/scan.js";
import { createOpenAiCompatibleClient } from "./llm/client.js";
import { confirmCandidates, type ConfirmedFix } from "./llm/confirm-loop.js";
import { readLlmEnv } from "./llm/env.js";
import type { LlmClient } from "./llm/types.js";
import { redact, redactOptions } from "./report/redact.js";
import { redactUnderworldReport } from "./report/redact-report.js";
import { makeSecretRedactor } from "./secrets/redact.js";
import type { CommitNote, SummonEntry, UnguardedFix, UnderworldReport } from "./report/types.js";
import { verifyAndTotal, type PhaseTotals, type UnverifiedReport } from "./report/verify.js";
import { hasTestSuite } from "./repo/test-suite.js";
import { validateRepo } from "./repo/validate.js";
import { runBaseline } from "./summon/baseline.js";
import { planDeps, type DepsPlan } from "./summon/deps-plan.js";
import { cleanStaleWorktrees } from "./summon/stale.js";
import { summonOne } from "./summon/summon-one.js";
import { SUGGEST_TEST_TIMEOUT_MS, suggestTests } from "./summon/suggest-test.js";
import { buildTestContexts } from "./summon/test-context.js";

const NO_DEPS: DepsPlan = { method: "none", workspace: false };

export type LlmChoice = { kind: "llm"; client: LlmClient } | { kind: "none"; warning?: string };

/**
 * Decide whether the engine's own LLM confirms Candidates. An injected client
 * always wins; otherwise all three `HADES_LLM_*` variables must be non-blank.
 * A partly configured LLM is the same as none, with a warning naming the
 * missing variables (never values).
 */
export function chooseLlm(
  deps: ResurrectDeps,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  /** Per-request timeout of a client built from the environment; injected clients keep their own. */
  timeoutMs?: number,
): LlmChoice {
  if (deps.llm !== undefined && deps.llm !== null) return { kind: "llm", client: deps.llm };
  if (deps.llm === null) return { kind: "none" };
  const names = ["HADES_LLM_BASE_URL", "HADES_LLM_API_KEY", "HADES_LLM_MODEL"];
  const missing = names.filter((name) => (env[name]?.trim() ?? "") === "");
  if (missing.length === 0) {
    const client = createOpenAiCompatibleClient(
      readLlmEnv(env),
      {
        ...(signal !== undefined ? { signal } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    );
    return { kind: "llm", client };
  }
  if (missing.length === names.length) return { kind: "none" };
  try {
    readLlmEnv(env);
  } catch (e) {
    return { kind: "none", warning: e instanceof Error ? e.message : String(e) };
  }
  return { kind: "none" };
}

type Confirmation = UnderworldReport["confirmation"];

/**
 * Run the whole summoning flow on a repo and return the Underworld report.
 * Never touches the real working tree: all test runs happen in temporary worktrees.
 * Order: validate, scan, choose fixes (host SHAs, engine LLM, or message rules),
 * test-suite check (only when the caller did not set `testCommand`), baseline,
 * confirm + summon (or confirm only for `no-tests`), verify SHAs, redact options.
 */
export async function resurrect(
  repoPath: string,
  options?: ResurrectOptions,
  deps: ResurrectDeps = {},
): Promise<UnderworldReport> {
  const opts: ResolvedOptions = resolveOptions(options);
  const signal = deps.signal;
  throwIfAborted(signal);
  // Checked on the raw input: an explicit testCommand always runs as usual.
  const explicitTestCommand = options?.testCommand !== undefined;

  const { repo, baseSha } = await validateRepo(repoPath);
  throwIfAborted(signal);
  // Stale cleanup runs at the start of every run, before any new worktree exists.
  // It takes the abort signal with a timeout bound, so cancellation interrupts
  // waiting (not mid-removal safety gates) and the run settles promptly.
  // Individual removal failures are still ignored; only an abort throws.
  const staleCleaned = await cleanStaleWorktrees(repo, signal !== undefined ? { signal } : {});
  throwIfAborted(signal);
  const apiKey = process.env["HADES_LLM_API_KEY"]?.trim() || undefined;
  const safeOptions = (): ResolvedOptions => redactOptions(opts, apiKey);
  const redactor = makeSecretRedactor(process.env, apiKey !== undefined ? [apiKey] : []);
  const clean = (report: UnderworldReport): UnderworldReport => redactUnderworldReport(report, redactor);
  const emit = (event: ProgressEvent): void => {
    if (deps.onProgress === undefined) return;
    try {
      deps.onProgress(event);
    } catch {
      // A throwing listener must not fail the run.
    }
  };

  const emptyPhase: PhaseTotals = {
    commitsScanned: 0,
    candidates: 0,
    rejectedByLlm: 0,
    llmErrors: 0,
    unchecked: 0,
    staleCleaned,
  };

  if (baseSha === undefined) {
    // Empty repo: nothing to scan, and no commit to verify.
    return clean({
      status: "ok",
      repo,
      baseSha: "",
      confirmation: "rules",
      options: safeOptions(),
      deps: NO_DEPS,
      warnings: [],
      entries: [],
      unguarded: [],
      rejected: [],
      llmErrors: [],
      totals: { ...emptyPhase, processed: 0, escaped: 0, buried: 0, lost: 0, unguarded: 0 },
      droppedUnverified: [],
    });
  }

  const commits = await scanCommits(repo, opts.maxCommits, baseSha);
  throwIfAborted(signal);
  const selection = selectCandidates(commits);
  // Nothing-to-revert Candidates (only test or non-code files changed) would only end as `lost`
  // runs and cost LLM calls. They are removed here, before the rules filter, the LLM loop and
  // `limit`. Host-chosen SHAs skip this split. One git call reads the files of all commits.
  let skippedNothingToRevert: number | undefined;
  if (selection.candidates.length > 0 && opts.shas === undefined) {
    const filesBySha = await readFilesForCommits(repo, opts.maxCommits, baseSha);
    throwIfAborted(signal);
    const matchers = {
      isTest: makeTestFileMatcher(opts.extraTestPatterns),
      isNonCode: makeNonCodeMatcher(opts.extraNonCodePatterns),
    };
    const keep = selection.candidates.filter(
      (c) => selectFiles(filesBySha.get(c.sha) ?? [], matchers).source.length > 0,
    );
    if (keep.length < selection.candidates.length) {
      skippedNothingToRevert = selection.candidates.length - keep.length;
      selection.candidates = keep;
    }
  }
  emit({ phase: "scan", commitsScanned: commits.length, candidates: selection.candidates.length });

  const noTests = !explicitTestCommand && !(await hasTestSuite(repo, baseSha));
  throwIfAborted(signal);

  const base = {
    repo,
    baseSha,
    options: safeOptions(),
    warnings: [] as string[],
    entries: [] as SummonEntry[],
    unguarded: [] as UnguardedFix[],
    rejected: [] as UnverifiedReport["rejected"],
    llmErrors: [] as UnverifiedReport["llmErrors"],
  };
  if (skippedNothingToRevert !== undefined) {
    base.warnings.push(
      `${skippedNothingToRevert} candidate(s) skipped: nothing to revert (only test or non-code files changed)`,
    );
  }
  const phase = (
    rejectedCount: number,
    llmErrorCount: number,
    uncheckedCount: number,
  ): PhaseTotals => ({
    commitsScanned: commits.length,
    candidates: selection.candidates.length,
    rejectedByLlm: rejectedCount,
    llmErrors: llmErrorCount,
    unchecked: uncheckedCount,
    staleCleaned,
    ...(skippedNothingToRevert !== undefined ? { skippedNothingToRevert } : {}),
  });

  // Host-chosen fixes are validated right after the scan, before any worktree
  // exists; the engine LLM is skipped for them entirely.
  let hostChosen: ConfirmedFix[] | undefined;
  let hostUnchecked = 0;
  if (opts.shas !== undefined) {
    const resolved = resolveShas(commits, opts.shas);
    if (!resolved.ok) {
      const bad = [
        ...resolved.unknown.map((s) => `unknown ${s}`),
        ...resolved.ambiguous.map((s) => `ambiguous ${s}`),
      ];
      throw new HadesConfigError(`Unknown or ambiguous SHA(s): ${bad.join("; ")}`);
    }
    const limited = opts.limit === undefined ? resolved.chosen : resolved.chosen.slice(0, opts.limit);
    hostChosen = limited.map((c) => ({ ...c, llmReason: "chosen by the host" }));
    hostUnchecked = resolved.chosen.length - limited.length;
  }

  // No Candidates: no LLM env, worktree or tests needed. Host-chosen fixes are
  // summoned even when the scan selected none.
  if (selection.candidates.length === 0 && hostChosen === undefined) {
    return clean(
      await verifyAndTotal(
        repo,
        { ...base, status: noTests ? "no-tests" : "ok", confirmation: "rules", deps: NO_DEPS },
        phase(0, 0, 0),
      ),
    );
  }

  const isHost = hostChosen !== undefined;
  let choiceConfirmation: Confirmation;
  let llmClient: LlmClient | undefined;
  if (isHost) {
    choiceConfirmation = "host";
  } else {
    const choice = chooseLlm(deps, process.env, signal);
    if (choice.kind === "none") {
      if (choice.warning !== undefined) base.warnings.push(choice.warning);
      choiceConfirmation = "rules";
    } else {
      choiceConfirmation = "llm";
      llmClient = choice.client;
    }
  }

  let plan: DepsPlan = NO_DEPS;
  let baseline: UnderworldReport["baseline"];
  if (!noTests) {
    plan = await planDeps(repo, opts);
    throwIfAborted(signal);
    if (plan.warning !== undefined) base.warnings.push(plan.warning);

    // Baseline runs before the LLM, so a broken test suite costs no LLM calls.
    emit({ phase: "baseline" });
    throwIfAborted(signal);
    const result = await runBaseline(repo, baseSha, plan, opts, signal);
    throwIfAborted(signal);
    baseline = result.passed
      ? { passed: true, excerpt: result.excerpt, worktreePath: result.worktreePath, cleanupWarning: result.cleanupWarning, cleanupError: result.cleanupError }
      : {
          passed: false,
          reason: result.reason,
          excerpt: result.excerpt,
          worktreePath: result.worktreePath,
          cleanupWarning: result.cleanupWarning,
          cleanupError: result.cleanupError,
        };
    if (!result.passed) {
      return clean(
        await verifyAndTotal(
          repo,
          { ...base, status: "baseline-failed", confirmation: choiceConfirmation, deps: planInfo(plan), baseline },
          phase(0, 0, 0),
        ),
      );
    }
  }

  // Finalize the fixes to summon: host SHAs as resolved, the engine LLM with
  // failure fallback, or the message rules when no LLM is configured.
  let fixes: ConfirmedFix[];
  let confirmation: Confirmation;
  let rejected: CommitNote[] = [];
  let llmErrors: CommitNote[] = [];
  let unchecked = 0;
  if (hostChosen !== undefined) {
    fixes = hostChosen;
    confirmation = "host";
    unchecked = hostUnchecked;
  } else if (llmClient === undefined) {
    const matched = selection.candidates.filter((c) => isRuleMatched(c.message));
    const skipped = selection.candidates.length - matched.length;
    if (skipped > 0) {
      base.warnings.push(
        `${skipped} commit(s) were listed only because the history is small; choose fixes with summon and pass shas`,
      );
    }
    const limited = opts.limit === undefined ? matched : matched.slice(0, opts.limit);
    fixes = limited.map((c) => ({ ...c, llmReason: "not checked: no LLM configured" }));
    confirmation = "rules";
    unchecked = matched.length - limited.length;
  } else {
    const outcome = await confirmCandidates(
      llmClient,
      selection.candidates,
      { limit: opts.limit, maxLlmChecks: opts.maxLlmChecks, fallback: true },
      (sha) => diffSummary(repo, sha),
      signal,
    );
    throwIfAborted(signal);
    // Redact before the reasons reach entries (summonOne) or unguarded.
    fixes = outcome.confirmed.map((c) => ({ ...c, llmReason: redact(c.llmReason, apiKey) }));
    confirmation = outcome.llmAnswered > 0 ? "llm" : "rules";
    rejected = outcome.rejected.map((n) => ({ ...n, reason: redact(n.reason, apiKey) }));
    llmErrors = outcome.llmErrors.map((n) => ({ ...n, reason: redact(n.reason, apiKey) }));
    unchecked = outcome.unchecked;
    if (outcome.fallbackWarning !== undefined) {
      base.warnings.push(redact(outcome.fallbackWarning, apiKey));
    }
  }
  base.rejected = rejected;
  base.llmErrors = llmErrors;
  emit({ phase: "choose", confirmation });

  if (noTests) {
    // Nothing is reverted or run, so no worktree is created.
    for (const fix of fixes) {
      throwIfAborted(signal);
      const files = await changedFiles(repo, fix.sha).catch(() => [] as string[]);
      base.unguarded.push({
        sha: fix.sha,
        message: fix.message,
        matchedRules: fix.matchedRules,
        llmReason: fix.llmReason,
        files,
      });
    }
  } else {
    // One at a time: predictable CPU, disk and port use, and simple cleanup.
    for (const [index, fix] of fixes.entries()) {
      throwIfAborted(signal);
      emit({ phase: "summon", state: "start", index, total: fixes.length, sha: fix.sha });
      const entry = await summonOne(repo, baseSha, fix, plan, opts, signal);
      throwIfAborted(signal);
      emit({ phase: "summon", state: "done", index, total: fixes.length, sha: fix.sha, label: entry.label });
      base.entries.push(entry);
    }
    // Step 6: Test context for every Escaped soul (two git calls in total); step 7: Suggested
    // tests when asked. Neither can fail the run or change a label.
    await addTestContexts(repo, baseSha, base, opts, apiKey, signal);
    if (opts.suggestTests) {
      await addSuggestedTests(base, opts, deps, apiKey, signal);
    }
  }

  const report = await verifyAndTotal(
    repo,
    {
      ...base,
      status: noTests ? "no-tests" : "ok",
      confirmation,
      deps: planInfo(plan),
      ...(baseline !== undefined ? { baseline } : {}),
    },
    phase(rejected.length, llmErrors.length, unchecked),
  );
  // Cancellation during file processing or verification must not yield a success report.
  throwIfAborted(signal);
  emit({ phase: "done" });
  // The completion listener may itself cancel the run.
  throwIfAborted(signal);
  return clean(report);
}

/** Attach Test context to each Escaped entry. A failure adds one warning; an abort propagates. */
async function addTestContexts(
  repo: string,
  baseSha: string,
  base: { entries: SummonEntry[]; warnings: string[]; options: ResolvedOptions },
  opts: ResolvedOptions,
  apiKey: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    const contexts = await buildTestContexts(repo, baseSha, base.entries, {
      testCommand: base.options.testCommand,
      excerptChars: opts.excerptChars,
      extraTestPatterns: opts.extraTestPatterns,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    for (const entry of base.entries) {
      const context = contexts.get(entry.sha);
      if (context !== undefined) entry.testContext = context;
    }
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof HadesAbortError) throw error;
    base.warnings.push(
      redact(`Test context could not be built: ${error instanceof Error ? error.message : String(error)}`, apiKey),
    );
  }
}

/** Ask the LLM for a Suggested test per Escaped soul; stored on the entries, never on disk. */
async function addSuggestedTests(
  base: { entries: SummonEntry[]; warnings: string[] },
  opts: ResolvedOptions,
  deps: ResurrectDeps,
  apiKey: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  // A client of its own, so the designed 60 s limit applies instead of the 30 s default of the
  // confirmation client. An injected client (tests, host) is used as it is.
  let client: LlmClient | undefined;
  const choice = chooseLlm(deps, process.env, signal, SUGGEST_TEST_TIMEOUT_MS);
  if (choice.kind === "llm") client = choice.client;
  else if (choice.warning !== undefined) base.warnings.push(redact(choice.warning, apiKey));
  if (client === undefined) {
    base.warnings.push(
      "Suggested tests need HADES_LLM_* or an injected LLM; the host AI can write them from testContext",
    );
    return;
  }
  const contexts = base.entries.flatMap((e) => (e.testContext !== undefined ? [e.testContext] : []));
  if (contexts.length === 0) return;
  const result = await suggestTests(client, contexts, {
    maxTestSuggestions: opts.maxTestSuggestions,
    extraTestPatterns: opts.extraTestPatterns,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(signal !== undefined ? { signal } : {}),
  });
  throwIfAborted(signal);
  for (const entry of base.entries) {
    const test = result.tests.get(entry.sha);
    if (test !== undefined) entry.suggestedTest = test;
  }
  base.warnings.push(...result.warnings);
}

function planInfo(plan: DepsPlan): { method: DepsPlan["method"]; workspace: boolean } {
  return { method: plan.method, workspace: plan.workspace };
}
