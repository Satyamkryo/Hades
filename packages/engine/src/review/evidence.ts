import { reviewGit } from "./git-read.js";

const ID = /^[0-9a-fA-F]{7,40}$/;

/**
 * Resolve commit ids (7 to 40 hex characters, short or full) with ONE `git cat-file
 * --batch-check` call. The ids go to git's stdin, one per line, so none can be read as an option.
 * An id that is missing, ambiguous, or names another kind of object (tree, blob, tag) is left
 * out of the result. Ids that are not 7 to 40 hex characters never reach git.
 *
 * Returns a map from the id as given (lower case) to the full lower-case commit SHA. Throws when
 * the git call fails; the caller decides what that means.
 */
export async function resolveCommitIds(
  repo: string,
  ids: Iterable<string>,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const valid = [...new Set([...ids].filter((id) => ID.test(id)).map((id) => id.toLowerCase()))];
  const resolved = new Map<string, string>();
  if (valid.length === 0) return resolved;
  const result = await reviewGit(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    input: `${valid.join("\n")}\n`,
    ...(signal ? { signal } : {}),
  });
  // git answers one line per input line, in the same order. A missing or ambiguous id is
  // printed as "<id> missing" / "<id> ambiguous", so only "<40 hex> commit" counts.
  const lines = result.stdout.split("\n");
  valid.forEach((id, i) => {
    const [full, kind] = (lines[i] ?? "").trim().split(/\s+/);
    if (kind === "commit" && full !== undefined && /^[0-9a-f]{40}$/.test(full)) resolved.set(id, full);
  });
  return resolved;
}
