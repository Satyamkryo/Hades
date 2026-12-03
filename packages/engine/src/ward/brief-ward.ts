import { HadesAbortError, HadesConfigError } from "../errors.js";
import { readBrief, rewriteBrief, type StoredBrief, type StoredWardSection } from "../review/brief-store.js";
import { withJudgmentLock } from "../review/verdict-store.js";
import type { ScannerName, ScannerRun } from "../runners/types.js";
import { findingDedupeKey, MAX_FINDINGS, type Finding } from "./finding.js";
import { computeLayoutFor } from "./layout.js";

export type { StoredWardSection };

/**
 * Store a Warding in the Stored brief's `ward` section under the Judgment
 * lock. The scan runs outside the lock; inside, the brief is re-read:
 * missing or expired gives "call judge again", an existing `ward` section
 * is returned as stored (a concurrent call won). Abort is checked once
 * before the write.
 */
export async function storeWard(
  hadesHome: string,
  brief: { judgmentId: string; repo: string },
  section: StoredWardSection,
  opts: { signal?: AbortSignal; now?: () => number } = {},
): Promise<{ brief: StoredBrief; alreadyStored: boolean }> {
  if (opts.signal?.aborted) throw new HadesAbortError();
  return withJudgmentLock(hadesHome, brief.repo, brief.judgmentId, async () => {
    const lookup = await readBrief(hadesHome, brief.repo, brief.judgmentId, (opts.now ?? Date.now)());
    if (lookup.status !== "found") {
      throw new HadesConfigError("This Judgment is unknown or expired; call judge again without judgmentId");
    }
    const current = lookup.brief;
    if (current.ward !== undefined) {
      return { brief: current, alreadyStored: true };
    }
    if (opts.signal?.aborted) throw new HadesAbortError();
    const next: StoredBrief = { ...current, schemaVersion: 2, ward: section };
    try {
      await rewriteBrief(hadesHome, next);
    } catch (error) {
      if (error instanceof HadesAbortError) throw error;
      throw new HadesConfigError("could not save the Warding findings");
    }
    return { brief: next, alreadyStored: false };
  });
}

export interface PendingAdditions {
  /** One run per re-run Scanner (pending ones only). */
  runs: ScannerRun[];
  /** New Findings (temp ids; renumbered here after the highest stored id). */
  findings: Finding[];
  counts: StoredWardSection["counts"];
  warnings: string[];
  incomplete: boolean;
}

function highestFindingNumber(findings: Finding[]): number {
  let max = 0;
  for (const f of findings) {
    const n = Number.parseInt(f.id.slice(1), 10);
    if (Number.isSafeInteger(n) && n > max) max = n;
  }
  return max;
}

/**
 * Append the Findings of pending Scanners to the Stored brief's `ward`
 * section under the Judgment lock. Inside, the brief is re-read: for each
 * Scanner, the run is updated only when it is still in the stored `pending`
 * (another process may have added it already; a Scanner still `downloading`
 * stays pending). New Findings whose dedupe key equals a stored one are
 * dropped; ids continue after the highest stored id so stored ids never
 * change. The layout is recomputed over the whole list and `layoutVersion`
 * is bumped.
 */
export async function appendWard(
  hadesHome: string,
  brief: { judgmentId: string; repo: string },
  additions: PendingAdditions,
  opts: { signal?: AbortSignal; now?: () => number } = {},
): Promise<{ brief: StoredBrief; added: number; stillPending: ScannerName[] }> {
  if (opts.signal?.aborted) throw new HadesAbortError();
  return withJudgmentLock(hadesHome, brief.repo, brief.judgmentId, async () => {
    const lookup = await readBrief(hadesHome, brief.repo, brief.judgmentId, (opts.now ?? Date.now)());
    if (lookup.status !== "found") {
      throw new HadesConfigError("This Judgment is unknown or expired; call judge again without judgmentId");
    }
    const current = lookup.brief;
    const stored = current.ward;
    if (stored === undefined) {
      throw new HadesConfigError("This Judgment has no Warding yet; call ward with this judgmentId first");
    }
    if (opts.signal?.aborted) throw new HadesAbortError();

    const runs = [...stored.scanners];
    const pending = new Set<ScannerName>(stored.pending);
    for (const run of additions.runs) {
      if (!pending.has(run.scanner)) continue;
      if (run.status === "notRequested") continue;
      const at = runs.findIndex((r) => r.scanner === run.scanner);
      if (at >= 0) runs[at] = run;
      else runs.push(run);
      if (run.status !== "downloading") pending.delete(run.scanner);
    }

    const seen = new Set(stored.findings.map((f) => findingDedupeKey(f as Finding)));
    let next = highestFindingNumber(stored.findings as Finding[]);
    const fresh: Finding[] = [];
    for (const finding of additions.findings) {
      const key = findingDedupeKey(finding);
      if (seen.has(key)) continue;
      seen.add(key);
      next += 1;
      if (next > MAX_FINDINGS) break;
      fresh.push({ ...finding, id: `f${next}` });
    }
    const incomplete = stored.incomplete || additions.incomplete || next >= MAX_FINDINGS;
    const merged = [...(stored.findings as Finding[]), ...fresh];
    const layout = computeLayoutFor(merged, "judgment");
    const section: StoredWardSection = {
      ...stored,
      scanners: runs,
      counts: additions.counts,
      findings: merged,
      layout,
      warnings: [...stored.warnings, ...additions.warnings],
      incomplete,
      pending: [...pending],
      layoutVersion: stored.layoutVersion + 1,
    };
    const nextBrief: StoredBrief = { ...current, schemaVersion: 2, ward: section };
    try {
      await rewriteBrief(hadesHome, nextBrief);
    } catch (error) {
      if (error instanceof HadesAbortError) throw error;
      throw new HadesConfigError("could not save the Warding findings");
    }
    return { brief: nextBrief, added: fresh.length, stillPending: [...pending] };
  });
}
