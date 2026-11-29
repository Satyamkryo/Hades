import { randomBytes } from "node:crypto";
import { runGit } from "../git/exec.js";
import { unquotePath } from "../git/unquote-path.js";

export interface ScannedCommit {
  sha: string;
  message: string;
  /** Repo-relative paths with `/` separators, C-unquoted. */
  paths: string[];
}

export interface ScanResult {
  commits: ScannedCommit[];
  /** Paths present at HEAD. */
  headPaths: Set<string>;
}

const SHA_40 = /^[0-9a-f]{40}$/;

export { unquotePath };


function parseLog(stdout: string, marker: string): ScannedCommit[] {
  const commits: ScannedCommit[] = [];
  for (const segment of stdout.split(`\x1e${marker}\n`)) {
    // `%H%x00%B%x00`, then one path per line. Bodies cannot hold NUL, so the
    // first two fields are fixed and the rest (rejoined) holds the paths.
    const fields = segment.split("\0");
    if (fields.length < 2) {
      continue;
    }
    const [sha, body] = fields as [string, string];
    if (sha === undefined || !SHA_40.test(sha)) {
      continue;
    }
    const paths = fields
      .slice(2)
      .join("\0")
      .split("\n")
      .filter((line) => line !== "")
      .map(unquotePath);
    commits.push({ sha, message: (body ?? "").replace(/\r?\n$/, ""), paths });
  }
  return commits;
}

/**
 * Two git calls: the name-only history (merges excluded, renames listed under
 * both names) and the path set at the recorded head. RankHaunted never touches the cache.
 */
export async function scanRepoHistory(
  repo: string,
  maxCommits: number,
  headSha: string,
): Promise<ScanResult> {
  const marker = `HADES-${randomBytes(8).toString("hex")}`;
  const log = await runGit(repo, [
    "-c",
    "core.quotePath=false",
    "log",
    "--no-merges",
    "--no-renames",
    "-n",
    String(maxCommits),
    "--name-only",
    `--format=%x1e${marker}%n%H%x00%B%x00`,
    headSha,
  ]);
  const tree = await runGit(repo, ["ls-tree", "-r", "-z", "--name-only", headSha]);
  const headPaths = new Set(tree.stdout.split("\0").filter((p) => p !== ""));
  return { commits: parseLog(log.stdout, marker), headPaths };
}
