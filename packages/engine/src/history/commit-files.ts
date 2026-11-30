import { runGit } from "../git/exec.js";
/**
 * Read the files changed by the newest `maxCommits` commits in one git call.
 * `--raw -z --no-renames` output is NUL-framed: a header token (`<40-hex sha>`), then for
 * each changed file a metadata token (`:<modes> <shas> <status>`, the first one prefixed
 * by a newline) followed by exactly one path token. The path token is consumed by
 * position, so a path can never be mistaken for a header, whatever characters it holds.
 * `-z` keeps spaces and unicode unquoted. `--no-renames` shows a rename as delete + add so
 * each path is classified on its own. Every listed commit gets an entry; one without
 * files (empty, or a merge) maps to `[]`.
 */
export async function readFilesForCommits(
  repo: string,
  maxCommits: number,
  head: string,
): Promise<Map<string, string[]>> {
  const { stdout } = await runGit(repo, [
    "log",
    "-n",
    String(maxCommits),
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "-z",
    "--format=%H",
    head,
  ]);
  const header = /^[0-9a-f]{40}$/i;
  const meta = /^\n?:[0-7]{6} [0-7]{6} [0-9a-f]{40} [0-9a-f]{40} [A-Z]$/i;
  const map = new Map<string, string[]>();
  const tokens = stdout.split("\0");
  let current: string[] | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (current !== undefined && meta.test(token) && i + 1 < tokens.length) {
      current.push(tokens[i + 1]!); // the path token that follows its metadata
      i++;
    } else if (header.test(token)) {
      current = [];
      map.set(token, current);
    }
  }
  return map;
}
