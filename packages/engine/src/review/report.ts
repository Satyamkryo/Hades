import { existingCommits } from "../git/verify-shas.js";
import { defaultHadesHome } from "../home/layout.js";
import { validateRepo } from "../repo/validate.js";
import { agentPrompt, escapedSoul } from "./derive.js";
import type { Omen, StoredEvidenceRef, StoredOmen } from "./omen-schema.js";
import { findNewestVerdict, type VerdictV1 } from "./verdict-store.js";

export type ReportOmen = StoredOmen & { escapedSoul: boolean; agentPrompt: string };

export type LatestVerdict =
  | { found: false; warnings: string[] }
  | {
      found: true;
      verdict: VerdictV1;
      path: string;
      ageMs: number;
      /** HEAD is still the commit HEAD was when the Judgment was made. */
      headMatches: boolean;
      omens: ReportOmen[];
      warnings: string[];
    };

/**
 * The newest verdict of a Repo (Requirement 14). Checks every SHA in it with one `cat-file`
 * call and drops Evidence refs whose commit no longer exists (the Omen stays, with a warning).
 * `escapedSoul` and `agentPrompt` are derived here, never read from the file. Runs no git
 * command besides the Repo validation and the SHA check, makes no host request and writes
 * nothing.
 */
export async function readLatestVerdict(
  repo: string,
  deps: { hadesHome?: string; now?: () => number } = {},
): Promise<LatestVerdict> {
  const hadesHome = deps.hadesHome ?? defaultHadesHome();
  const now = (deps.now ?? Date.now)();
  const validated = await validateRepo(repo);
  const { found, warnings } = await findNewestVerdict(hadesHome, validated.repo);
  if (found === undefined) return { found: false, warnings };

  const shas = new Set<string>();
  for (const o of found.verdict.omens) {
    for (const ref of o.evidence ?? []) if (ref.kind === "commit" || ref.kind === "escaped") shas.add(ref.sha);
  }
  let existing: Set<string> | undefined;
  try {
    existing = await existingCommits(validated.repo, shas);
  } catch {
    warnings.push("the commits in this verdict could not be checked");
  }
  let dropped = 0;
  const omens: ReportOmen[] = found.verdict.omens.map((stored) => {
    let evidence: StoredEvidenceRef[] | undefined = stored.evidence;
    if (existing !== undefined && evidence !== undefined) {
      evidence = evidence.filter((ref) => {
        if (ref.kind === "echo" || ref.kind === "haunted" || ref.kind === "finding") return true;
        const keep = existing.has(ref.sha);
        if (!keep) dropped++;
        return keep;
      });
    }
    const omen: StoredOmen = { ...stored, ...(evidence !== undefined ? { evidence } : {}) };
    const plain: Omen = omen;
    return { ...omen, escapedSoul: escapedSoul(plain), agentPrompt: agentPrompt(plain) };
  });
  if (dropped > 0) warnings.push(`${dropped} evidence ref(s) were dropped because their commit no longer exists`);
  return {
    found: true,
    verdict: found.verdict,
    path: found.path,
    ageMs: Math.max(0, now - found.mtimeMs),
    headMatches: (validated.baseSha ?? null) === found.verdict.headAtJudge,
    omens,
    warnings,
  };
}
