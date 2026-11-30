import { execFile, type ChildProcess } from "node:child_process";
import { GitError, HadesAbortError } from "../errors.js";
import { gitBinary } from "./binary.js";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface RunGitOptions {
  /** Return the result instead of throwing GitError on a non-zero exit. */
  allowFail?: boolean;
  /** Text written to git's stdin, which is then closed (e.g. SHAs for `cat-file --batch-check`). */
  input?: string;
  /** Abort the git child process. Aborts reject with HadesAbortError. */
  signal?: AbortSignal;
}

const REPOSITORY_ENV_OVERRIDES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

export function gitEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  for (const name of Object.keys(env)) {
    const matchedName = platform === "win32" ? name.toUpperCase() : name;
    if (
      REPOSITORY_ENV_OVERRIDES.has(matchedName) ||
      matchedName === "HADES_LLM_API_KEY" ||
      matchedName === "GITHUB_TOKEN" ||
      matchedName === "HADES_GITHUB_ENTERPRISE_TOKEN"
    ) {
      delete env[name];
    }
  }
  return env;
}

/**
 * Number of `runGit` calls made by this process. A diagnostic counter for the
 * history reader's git process budget; deliberately not exported from `index.ts`.
 */
let gitCalls = 0;

export function gitCallCount(): number {
  return gitCalls;
}

/** Upper bound for waiting on an aborted git child to exit before rejecting. */
const ABORT_EXIT_GRACE_MS = 5_000;

/**
 * Node reports an abort as soon as the kill is sent, before the child has exited. Callers
 * clean up after a rejection (e.g. removing a worktree git is still writing), so wait,
 * bounded, until the process is really gone.
 */
function rejectAfterExit(child: ChildProcess, reject: () => void): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    reject();
    return;
  }
  const done = (): void => {
    clearTimeout(timer);
    reject();
  };
  const timer = setTimeout(done, ABORT_EXIT_GRACE_MS);
  child.once("exit", done);
}

/**
 * Run git without a shell (arguments are an array, so paths are never parsed by a shell).
 * GIT_TERMINAL_PROMPT=0 stops credential prompts from blocking; LC_ALL=C gives stable
 * English output for parsing.
 */
export function runGit(cwd: string, args: string[], opts: RunGitOptions = {}): Promise<GitResult> {
  gitCalls += 1;
  if (opts.signal?.aborted) return Promise.reject(new HadesAbortError());
  let binary: string;
  try {
    // Throws HadesConfigError for an invalid HADES_GIT_PATH, before anything runs.
    binary = gitBinary();
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        env: gitEnvironment(),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (opts.signal?.aborted) {
          rejectAfterExit(child, () => reject(new HadesAbortError()));
          return;
        }
        const command = `git ${args.join(" ")}`;
        if (!error) {
          resolve({ stdout, stderr, code: 0 });
          return;
        }
        const code = typeof error.code === "number" ? error.code : null;
        if (code === null) {
          // Spawn failure (git missing), buffer overflow, etc. Never "allowed".
          reject(new GitError(command, null, `${error.message}\n${stderr}`));
          return;
        }
        if (opts.allowFail) {
          resolve({ stdout, stderr, code });
          return;
        }
        reject(new GitError(command, code, stderr));
      },
    );
    if (opts.input !== undefined) {
      const stdin = child.stdin;
      if (stdin) {
        // git may exit before reading stdin (e.g. bad arguments); an EPIPE
        // on a closed pipe must not crash the process.
        stdin.on("error", () => {});
        stdin.end(opts.input);
      }
    }
  });
}
