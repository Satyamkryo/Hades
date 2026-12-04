import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { HadesAbortError } from "../errors.js";
import { killTree } from "../util/kill-tree.js";

export interface RunResult {
  code: number | null;
  timedOut: boolean;
  spawnError?: string;
  output: string;
  durationMs: number;
}

export interface RunOptions {
  timeoutMs: number;
  excerptChars: number;
  /** When aborted, the process tree is killed and the promise rejects with HadesAbortError. */
  signal?: AbortSignal;
}

const KILL_GRACE_MS = 5000;
const activeChildren = new Set<ChildProcess>();

function closeChildStreams(child: ChildProcess): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.stdin?.destroy();
  child.unref();
}

/** Terminate every active command and wait briefly for each shell process to close. */
export async function terminateRunningCommands(): Promise<void> {
  const children = [...activeChildren];
  if (children.length === 0) return;
  for (const child of children) {
    if (child.pid !== undefined) killTree(child.pid);
  }
  await Promise.race([
    Promise.all(children.map((child) => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("close", () => resolve());
    }))),
    new Promise<void>((resolve) => setTimeout(resolve, KILL_GRACE_MS)),
  ]);
}

/**
 * Environment for a repo's test or install command: no LLM key and no git host token, so a
 * script of the repo cannot print them into a test output excerpt.
 */
export function testCommandEnv(
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, CI: "true" };
  for (const name of Object.keys(env)) {
    const key = platform === "win32" ? name.toUpperCase() : name;
    if (
      key === "HADES_LLM_API_KEY" ||
      key === "GITHUB_TOKEN" ||
      key === "HADES_GITHUB_ENTERPRISE_TOKEN" ||
      key === "HADES_GITHUB_WRITE_TOKEN" ||
      key === "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN" ||
      key === "GIT_DIR" ||
      key === "GIT_WORK_TREE"
    ) {
      delete env[name];
    }
  }
  return env;
}

/** Run a shell command line with a timeout; keeps only the last `excerptChars` of output. */
export function runCommand(cmd: string, cwd: string, opts: RunOptions): Promise<RunResult> {
  const start = Date.now();
  const env = testCommandEnv(process.env);
  if (opts.signal?.aborted) return Promise.reject(new HadesAbortError());

  return new Promise<RunResult>((resolve, reject) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let abortTimer: NodeJS.Timeout | undefined;
    let spawnError: string | undefined;

    const cleanupAbort = (): void => {
      opts.signal?.removeEventListener("abort", onAbort);
      if (abortTimer) clearTimeout(abortTimer);
    };

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      cleanupAbort();
      flushDecoder();
      const result: RunResult = { code, timedOut, output, durationMs: Date.now() - start };
      if (spawnError !== undefined) result.spawnError = spawnError;
      resolve(result);
    };

    const failAbort = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      cleanupAbort();
      reject(new HadesAbortError());
    };

    let child: ChildProcess | undefined;

    const onAbort = (): void => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      try {
        if (child?.pid !== undefined) killTree(child.pid);
      } catch {
        // Already gone.
      }
      // Give the shell a moment to close, then reject even if it lingers.
      abortTimer = setTimeout(() => {
        if (child) {
          activeChildren.delete(child);
          closeChildStreams(child);
          try {
            child.kill("SIGKILL");
          } catch {
            // Streams already closed.
          }
        }
        failAbort();
      }, KILL_GRACE_MS);
    };

    // One decoder per stream: an incomplete multi-byte character at the end
    // of a stdout chunk must not be completed with stderr bytes (or vice versa).
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const capOutput = (): void => {
      if (output.length > opts.excerptChars) {
        output = opts.excerptChars > 0 ? output.slice(-opts.excerptChars) : "";
      }
    };
    // Decode with StringDecoder so a multi-byte character split across
    // chunks is not garbled.
    const appendStdout = (chunk: Buffer): void => {
      output += stdoutDecoder.write(chunk);
      capOutput();
    };
    const appendStderr = (chunk: Buffer): void => {
      output += stderrDecoder.write(chunk);
      capOutput();
    };
    const flushDecoder = (): void => {
      output += stdoutDecoder.end();
      output += stderrDecoder.end();
      capOutput();
    };

    try {
      child = spawn(cmd, {
        cwd,
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env,
      });
      activeChildren.add(child);
    } catch (e) {
      spawnError = e instanceof Error ? e.message : String(e);
      finish(null);
      return;
    }

    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", appendStdout);
    child.stderr?.on("data", appendStderr);
    child.on("error", (e) => {
      if (opts.signal?.aborted) {
        failAbort();
        return;
      }
      spawnError = e.message;
      finish(null);
    });
    child.on("exit", () => {
      if (child?.pid !== undefined) killTree(child.pid);
    });
    child.on("close", (code) => {
      if (child) activeChildren.delete(child);
      if (opts.signal?.aborted) {
        failAbort();
        return;
      }
      finish(code);
    });

    timer = setTimeout(() => {
      timedOut = true;
      if (child?.pid !== undefined) killTree(child.pid);
      graceTimer = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          spawnError = `process did not terminate within ${KILL_GRACE_MS}ms after timeout`;
        }
        if (child) {
          activeChildren.delete(child);
          closeChildStreams(child);
          try {
            child.kill("SIGKILL");
          } catch {
            // The streams are already closed; preserve the termination failure as spawnError.
          }
        }
        finish(null);
      }, KILL_GRACE_MS);
    }, opts.timeoutMs);
  });
}
