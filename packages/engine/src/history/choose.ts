import type { Candidate } from "../llm/confirm-loop.js";
import { matchRules } from "./candidates.js";
import type { CommitInfo } from "./scan.js";

export type ResolveShasResult =
  | { ok: true; chosen: Candidate[] }
  | { ok: false; unknown: string[]; ambiguous: string[] };

/**
 * Resolve host-chosen SHAs (full or short, any case) against the scanned
 * commits. Each input must match exactly one scanned commit by prefix.
 * Duplicates resolve once; results come back in scan order (newest first)
 * with their rule matches (possibly empty). Pure.
 */
export function resolveShas(commits: CommitInfo[], shas: string[]): ResolveShasResult {
  const unknown: string[] = [];
  const ambiguous: string[] = [];
  const picked = new Map<string, Candidate>();
  for (const raw of shas) {
    const prefix = raw.toLowerCase();
    const hits = commits.filter((c) => c.sha.toLowerCase().startsWith(prefix));
    if (hits.length === 0) {
      unknown.push(raw);
      continue;
    }
    if (hits.length > 1) {
      ambiguous.push(raw);
      continue;
    }
    const hit = hits[0]!;
    if (!picked.has(hit.sha)) {
      picked.set(hit.sha, { ...hit, matchedRules: matchRules(hit.message) });
    }
  }
  if (unknown.length > 0 || ambiguous.length > 0) {
    return { ok: false, unknown, ambiguous };
  }
  // Scan order, each commit once.
  const chosen = commits.filter((c) => picked.has(c.sha)).map((c) => picked.get(c.sha)!);
  return { ok: true, chosen };
}
