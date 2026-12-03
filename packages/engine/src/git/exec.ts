import { execFile, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { GitError, HadesAbortError, HadesConfigError } from "../errors.js";
import { canonicalForComparison, isInside } from "../home/inside.js";
import { gitBinary } from "./binary.js";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Like `GitResult`, but stdout is a Buffer (for `cat-file --batch` blobs). */
export interface GitBufferResult {
  stdout: Buffer;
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
  /**
   * Run git on this copy of the index (sets `GIT_INDEX_FILE` for this one child, after the
   * inherited override variables are stripped). Refused with a HadesConfigError unless the path
   * resolves to a place inside the OS temp directory under a `hades-judgment-index-*` folder, so
   * it can never point at a repo's own index or any other file.
   */
  indexFile?: string;
}

/** Folder name prefix of the private index copies made for a Judgment (`review/git-read.ts`). */
export const INDEX_COPY_PREFIX = "hades-judgment-index-";

/**
 * Check an `indexFile` and return its absolute path. Links and `..` are resolved and case is
 * folded on Windows before the comparison, so a link or a look-alike path cannot get through.
 */
function checkedIndexFile(file: string): string {
  const refuse = (): HadesConfigError =>
    new HadesConfigError(
      `indexFile must be a file inside a ${INDEX_COPY_PREFIX}* folder in the OS temp directory`,
    );
  if (typeof file !== "string" || !path.isAbsolute(file)) throw refuse();
  const tmp = canonicalForComparison(os.tmpdir());
  const target = canonicalForComparison(file);
  if (!isInside(tmp, target)) throw refuse();
  const parts = path.relative(tmp, target).split(path.sep);
  // `<tmp>/hades-judgment-index-*/<something>`: the file is below the folder, not the folder.
  if (parts.length < 2 || !parts[0]!.startsWith(INDEX_COPY_PREFIX)) throw refuse();
  return path.resolve(file);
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
      matchedName === "HADES_GITHUB_ENTERPRISE_TOKEN" ||
      matchedName === "HADES_GITHUB_WRITE_TOKEN" ||
      matchedName === "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN"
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
  return runGitInner(cwd, args, opts, "utf8");
}

/**
 * Same code path as `runGit`, but stdout is a Buffer (for `cat-file --batch`
 * on binary-safe content). Shares the call counter, index-file checks, abort
 * handling and error mapping with `runGit`.
 */
export function runGitBuffer(
  cwd: string,
  args: string[],
  opts: RunGitOptions = {},
): Promise<GitBufferResult> {
  return runGitInner(cwd, args, opts, "buffer");
}

function runGitInner(
  cwd: string,
  args: string[],
  opts: RunGitOptions,
  encoding: "utf8" | "buffer",
): Promise<GitResult> & Promise<GitBufferResult> {
  // Refused before anything runs; a refused call is not counted as a git call.
  let indexFile: string | undefined;
  if (opts.indexFile !== undefined) {
    try {
      indexFile = checkedIndexFile(opts.indexFile);
    } catch (error) {
      return Promise.reject(error) as Promise<GitResult> & Promise<GitBufferResult>;
    }
  }
  gitCalls += 1;
  if (opts.signal?.aborted)
    return Promise.reject(new HadesAbortError()) as Promise<GitResult> & Promise<GitBufferResult>;
  let binary: string;
  try {
    // Throws HadesConfigError for an invalid HADES_GIT_PATH, before anything runs.
    binary = gitBinary();
  } catch (error) {
    return Promise.reject(error) as Promise<GitResult> & Promise<GitBufferResult>;
  }
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      {
        cwd,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        encoding,
        env:
          indexFile === undefined
            ? gitEnvironment()
            : { ...gitEnvironment(), GIT_INDEX_FILE: indexFile },
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      },
      (
        error: unknown,
        stdout: unknown,
        stderr: unknown,
      ) => {
        if (opts.signal?.aborted) {
          rejectAfterExit(child, () => reject(new HadesAbortError()));
          return;
        }
        const command = `git ${args.join(" ")}`;
        const stderrText = (
          typeof stderr === "string" ? stderr : (stderr as Buffer | undefined)?.toString("utf8") ?? ""
        );
        if (!error) {
          resolve({ stdout: stdout as never, stderr: stderrText, code: 0 });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string };
        const code = typeof err.code === "number" ? err.code : null;
        if (code === null) {
          // Spawn failure (git missing), buffer overflow, etc. Never "allowed".
          reject(new GitError(command, null, `${err.message}\n${stderrText}`));
          return;
        }
        if (opts.allowFail) {
          resolve({ stdout: stdout as never, stderr: stderrText, code });
          return;
        }
        reject(new GitError(command, code, stderrText));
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
  }) as Promise<GitResult> & Promise<GitBufferResult>;
}
