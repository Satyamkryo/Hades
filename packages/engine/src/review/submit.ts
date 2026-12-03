import { HadesAbortError, HadesConfigError } from "../errors.js";
import { defaultHadesHome } from "../home/layout.js";
import { findBriefById } from "./brief-store.js";
import { agentPrompt, escapedSoul } from "./derive.js";
import { makeSecretRedactor } from "../secrets/redact.js";
import type { Rejection, RejectCode, Severity } from "./omen-schema.js";
import { validateOmens } from "./validate.js";
import { updateVerdict, type VerdictCounts } from "./verdict-store.js";

const MAX_OMENS_PER_CALL = 100;
const MAX_SUMMARY = 4000;

export interface SubmitDeps {
  /** Tests only: the Hades home folder instead of `~/.hades`. */
  hadesHome?: string;
  now?: () => number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface AcceptedOmen {
  /** Position in the submitted list. */
  index: number;
  id: string;
  severity: Severity;
  escapedSoul: boolean;
  agentPrompt: string;
  saved: boolean;
}

export interface SubmitResult {
  judgmentId: string;
  accepted: AcceptedOmen[];
  rejected: Rejection[];
  /** Counts by severity for the whole verdict so far. */
  counts: VerdictCounts;
  summaryStored: boolean;
  verdictPath: string | null;
  warnings: string[];
}

const NONE: VerdictCounts = { critical: 0, warning: 0, nitpick: 0 };

function rejectAll(count: number, code: RejectCode, reason: string): Rejection[] {
  return Array.from({ length: count }, (_, index) => ({ index, code, reason }));
}

/**
 * Check Omens against a Stored brief and the Repo's git history, and save the accepted ones in
 * the verdict of the Judgment (Requirements 11 to 13). Makes no LLM call and no host request.
 * An unknown or expired id rejects every Omen with that code and stores nothing, not even the
 * summary. Omen text and the summary are redacted before they are checked or stored. A bad Omen
 * is a rejection, not an error. Never writes inside the Repo.
 */
export async function submitOmens(
  judgmentId: string,
  omens: readonly unknown[],
  summary: string | undefined,
  deps: SubmitDeps = {},
): Promise<SubmitResult> {
  if (!Array.isArray(omens) || omens.length > MAX_OMENS_PER_CALL) {
    throw new HadesConfigError(`omens must be a list of at most ${MAX_OMENS_PER_CALL} items`);
  }
  if (summary !== undefined && (typeof summary !== "string" || summary.length < 1 || summary.length > MAX_SUMMARY)) {
    throw new HadesConfigError(`summary must be 1 to ${MAX_SUMMARY} characters`);
  }
  if (deps.signal?.aborted) throw new HadesAbortError();
  const hadesHome = deps.hadesHome ?? defaultHadesHome();
  const now = (deps.now ?? Date.now)();
  const redactor = makeSecretRedactor(deps.env ?? process.env);

  const found = await findBriefById(hadesHome, judgmentId, now);
  if (found.status !== "found") {
    const expired = found.status === "expired";
    return {
      judgmentId,
      accepted: [],
      rejected: rejectAll(
        omens.length,
        expired ? "expired" : "unknown-judgment",
        expired ? "This Judgment expired; call judge again." : "No Judgment with this id; call judge again.",
      ),
      counts: { ...NONE },
      summaryStored: false,
      verdictPath: null,
      warnings: found.warning !== undefined ? [found.warning] : [],
    };
  }
  const brief = found.brief;
  const storedSummary = summary === undefined ? undefined : redactor.text(summary);

  const update = await updateVerdict(hadesHome, brief, { now, ...(deps.signal ? { signal: deps.signal } : {}) }, async (state) => {
    // Re-read inside the lock: a Warding may have been stored between the lookup above and now.
    const fresh = await findBriefById(hadesHome, judgmentId, now);
    if (fresh.status !== "found") {
      const expired = fresh.status === "expired";
      const rejected = rejectAll(
        omens.length,
        expired ? "expired" : "unknown-judgment",
        expired ? "This Judgment expired; call judge again." : "No Judgment with this id; call judge again.",
      );
      return {
        accepted: [],
        write: false,
        value: { accepted: [], rejected, warnings: fresh.warning !== undefined ? [fresh.warning] : [] },
      };
    }
    const result = await validateOmens(omens, fresh.brief, state, { redact: (t) => redactor.text(t), ...(deps.signal ? { signal: deps.signal } : {}) });
    if (deps.signal?.aborted) throw new HadesAbortError();
    return {
      accepted: result.accepted.map((a) => a.omen),
      ...(storedSummary !== undefined ? { summary: storedSummary } : {}),
      // An empty list records a verdict with no Omens; otherwise write only when something changes.
      write: result.accepted.length > 0 || storedSummary !== undefined || omens.length === 0,
      value: result,
    };
  });

  const { accepted: acceptedIn, rejected, warnings: validateWarnings } = update.value;
  const accepted: AcceptedOmen[] = update.added.map((omen, i) => ({
    index: acceptedIn[i]!.index,
    id: omen.id,
    severity: omen.severity,
    escapedSoul: escapedSoul(omen),
    agentPrompt: agentPrompt(omen),
    saved: update.saved,
  }));
  return {
    judgmentId,
    accepted,
    rejected,
    counts: update.verdict?.counts ?? { ...NONE },
    summaryStored: update.saved && storedSummary !== undefined,
    verdictPath: update.path,
    warnings: [...new Set([...validateWarnings, ...update.warnings])],
  };
}
