import { throwIfAborted } from "../abort.js";
import { HadesConfigError } from "../errors.js";
import { isRuleMatched } from "../history/candidates.js";
import type { CommitInfo } from "../history/scan.js";
import type { CandidateRule, CommitNote } from "../report/types.js";
import { confirmFix } from "./confirm.js";
import type { LlmClient } from "./types.js";

export interface Candidate extends CommitInfo {
  matchedRules: CandidateRule[];
}

export interface ConfirmedFix extends Candidate {
  llmReason: string;
}

export interface ConfirmationOutcome {
  confirmed: ConfirmedFix[];
  rejected: CommitNote[];
  llmErrors: CommitNote[];
  /** Candidates left undecided because of `limit` or `maxLlmChecks`. */
  unchecked: number;
  /** Candidates confirmed or rejected by an LLM answer (not by rules fallback). */
  llmAnswered: number;
  /** Set in fallback mode when the LLM failed; names the failure, never the key. */
  fallbackWarning?: string;
}

export interface ConfirmationOptions {
  limit?: number;
  maxLlmChecks: number;
  /**
   * Decide failed checks by the message rules instead of failing the run.
   * Default off, which keeps today's behaviour for any other caller.
   */
  fallback?: boolean;
}

/** After this many transport failures at the very start of a run, the endpoint is unreachable. */
const UNREACHABLE_AFTER = 3;

/**
 * Check Candidates with the LLM, newest first (the caller passes them in that order).
 * Stops when `limit` fixes are confirmed or `maxLlmChecks` calls were made; failed
 * calls count as checks. Throws HadesConfigError("LLM unreachable") if the first 3
 * checks all fail with HTTP or network errors, and lets auth errors (401/403/404) through.
 *
 * With `fallback` (used by `resurrect`), a failed check is decided by the message
 * rules instead: a rule match confirms with `not checked: LLM failed (<reason>)`,
 * anything else is rejected. An auth error or "LLM unreachable" stops further LLM
 * calls and decides the rest by the rules. Nothing throws for LLM failures.
 */
export async function confirmCandidates(
  client: LlmClient,
  candidates: Candidate[],
  options: ConfirmationOptions,
  summarize: (sha: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<ConfirmationOutcome> {
  const confirmed: ConfirmedFix[] = [];
  const rejected: CommitNote[] = [];
  const llmErrors: CommitNote[] = [];
  let checks = 0;
  // Candidates decided by the rules after the LLM stopped, without an LLM call of their own.
  let ruleOnly = 0;
  let llmAnswered = 0;
  let leadingTransportErrors = 0;
  let fallbackWarning: string | undefined;
  let stopped = false;
  let stopReason = "";

  const note = (candidate: Candidate, reason: string): CommitNote => ({
    sha: candidate.sha,
    message: candidate.message,
    reason,
  });

  const decideByRules = (candidate: Candidate, reason: string): void => {
    if (isRuleMatched(candidate.message)) {
      confirmed.push({ ...candidate, llmReason: `not checked: LLM failed (${reason})` });
    } else {
      rejected.push(note(candidate, "not a bug fix (rules)"));
    }
  };

  for (const candidate of candidates) {
    throwIfAborted(signal);
    if (options.limit !== undefined && confirmed.length >= options.limit) break;
    // The budget limits LLM calls only; once stopped, the rules decide the rest.
    if (!stopped && checks >= options.maxLlmChecks) break;

    let summary: string;
    try {
      summary = await summarize(candidate.sha);
    } catch (e) {
      // An abort during the summary must stop the run, not fall back.
      throwIfAborted(signal);
      if ((e as Error)?.name === "HadesAbortError") throw e;
      summary = "(diff summary unavailable)";
    }

    throwIfAborted(signal);
    if (stopped) {
      decideByRules(candidate, stopReason);
      ruleOnly++;
      continue;
    }

    let result: Awaited<ReturnType<typeof confirmFix>>;
    try {
      result = await confirmFix(client, candidate, summary);
    } catch (e) {
      if (options.fallback !== true) throw e;
      const message = e instanceof Error ? e.message : String(e);
      const auth = /^LLM endpoint returned (\d{3})/.exec(message);
      if (auth === null) throw e;
      checks++;
      const failure = note(candidate, message);
      llmErrors.push(failure);
      fallbackWarning ??= `LLM failed (${auth[1]}): ${message}`;
      stopped = true;
      stopReason = message;
      decideByRules(candidate, stopReason);
      continue;
    }
    checks++;

    if (result.kind === "confirmed") {
      confirmed.push({ ...candidate, llmReason: result.reason });
      llmAnswered++;
    } else if (result.kind === "rejected") {
      rejected.push(note(candidate, result.reason));
      llmAnswered++;
    } else {
      llmErrors.push(note(candidate, result.reason));
      if (options.fallback === true) {
        fallbackWarning ??= `LLM failed (${
          result.transport ? "transport" : "invalid answer"
        }): ${result.reason}`;
        stopReason = result.reason;
        decideByRules(candidate, result.reason);
      }
    }

    if (checks <= UNREACHABLE_AFTER) {
      if (result.kind === "error" && result.transport) leadingTransportErrors++;
      if (checks === UNREACHABLE_AFTER && leadingTransportErrors === UNREACHABLE_AFTER) {
        if (options.fallback !== true) throw new HadesConfigError("LLM unreachable");
        stopped = true;
      }
    }
  }

  const outcome: ConfirmationOutcome = {
    confirmed,
    rejected,
    llmErrors,
    unchecked: candidates.length - checks - ruleOnly,
    llmAnswered,
  };
  if (fallbackWarning !== undefined) outcome.fallbackWarning = fallbackWarning;
  return outcome;
}
