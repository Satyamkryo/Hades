import { realpath } from "node:fs/promises";
import path from "node:path";
import { HadesConfigError, GitError } from "../errors.js";
import { runGit } from "../git/exec.js";

export interface ValidatedRepo {
  /** Absolute path of the repo root. */
  repo: string;
  /** HEAD commit, or undefined for an empty repo (no commits yet). */
  baseSha: string | undefined;
  /** True when the repo has a shallow boundary (`--is-shallow-repository`). */
  shallow: boolean;
}

const MIN_GIT: [number, number] = [2, 30];

export function parseGitVersion(text: string): [number, number] | undefined {
  const m = /git version (\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

export function isSupportedGit(v: [number, number]): boolean {
  return v[0] > MIN_GIT[0] || (v[0] === MIN_GIT[0] && v[1] >= MIN_GIT[1]);
}

async function normalize(p: string): Promise<string> {
  const real = await realpath(p);
  const resolved = path.resolve(real);
  // Windows paths are case-insensitive; compare in one case.
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function validateRepo(repoPath: string): Promise<ValidatedRepo> {
  if (!path.isAbsolute(repoPath)) {
    throw new HadesConfigError(`Repo path must be absolute: ${repoPath}`);
  }

  let versionText: string;
  try {
    versionText = (await runGit(process.cwd(), ["--version"])).stdout;
  } catch (e) {
    throw new HadesConfigError(`git is not available: ${(e as Error).message}`);
  }
  const version = parseGitVersion(versionText);
  if (!version || !isSupportedGit(version)) {
    throw new HadesConfigError(`git >= 2.30 is required, found: ${versionText.trim()}`);
  }

  let real: string;
  try {
    real = await realpath(repoPath);
  } catch {
    throw new HadesConfigError(`Repo path does not exist: ${repoPath}`);
  }

  // One call for all three answers: the toplevel, the object format
  // (--show-object-format, git >= 2.29) and whether the repo is shallow.
  const top = await runGit(real, ["rev-parse", "--show-toplevel", "--show-object-format", "--is-shallow-repository"], {
    allowFail: true,
  });
  if (top.code !== 0) {
    throw new HadesConfigError(`Not a git repository: ${repoPath}`);
  }
  // git prints forward slashes on Windows; realpath normalises both sides.
  const [toplevel = "", objectFormat = "", shallowMarker = ""] = top.stdout.split(/\r?\n/).map((s) => s.trim());
  const shallow = shallowMarker === "true";
  const [a, b] = await Promise.all([normalize(toplevel), normalize(real)]);
  if (a !== b) {
    throw new HadesConfigError(
      `Repo path must be the repository root (${toplevel}), not a subfolder: ${repoPath}`,
    );
  }

  // Hades reads 40-hex commit ids everywhere; SHA-256 repositories would otherwise
  // look like empty history, so reject them up front.
  if (objectFormat !== "sha1") {
    throw new HadesConfigError(
      `Unsupported object format "${objectFormat}": only SHA-1 repositories are supported: ${repoPath}`,
    );
  }

  const head = await runGit(real, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    allowFail: true,
  });
  if (head.code === 0) {
    return { repo: real, baseSha: head.stdout.trim(), shallow };
  }
  // Exit 1 with --quiet means "no such commit": an empty repo.
  if (head.code === 1) {
    return { repo: real, baseSha: undefined, shallow };
  }
  throw new GitError("git rev-parse --verify HEAD", head.code, head.stderr);
}
