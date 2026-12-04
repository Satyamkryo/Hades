import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { HadesAbortError } from "../errors.js";
import { killTree } from "../util/kill-tree.js";
import type { ScannerExec } from "./types.js";

const KILL_GRACE_MS = 5000;
const STDERR_TAIL_CHARS = 2048;

function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(text.length - max);
}

/**
 * Run one Scanner program with an argument array and no shell.
 *
 * Uses `spawn` (not `execFile`) so POSIX process-group isolation is explicit
 * (`detached: true` is a documented `spawn` option; the child leads its own
 * group, so `killTree(-pid)` ends the Scanner and its workers). `windowsHide`
 * stays set; `shell` is never enabled.
 *
 * An own timer kills the whole process tree on timeout; a fallback resolves
 * `timedOut` after the kill grace even when a worker inherited stdout and
 * keeps the pipe open, so the run still ends near the deadline. Abort rejects
 * with `HadesAbortError` after the tree is gone.
 */
export const runScanner: ScannerExec = (binary, args, opts) =>
  new Promise((resolve, reject) => {
    const start = Date.now();
    if (opts.signal?.aborted) {
      reject(new HadesAbortError());
      return;
    }

    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let timedOut = false;
    let tooLarge = false;
    let abortRequested = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (forceTimer) clearTimeout(forceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const finishTooLarge = (): void => {
      if (settled) return;
      settled = true;
      try {
        child.stdout?.destroy();
      } catch {
        // Already gone.
      }
      try {
        child.stderr?.destroy();
      } catch {
        // Already gone.
      }
      cleanup();
      resolve({
        code: null,
        timedOut,
        aborted: false,
        tooLarge: true,
        stdout: "",
        stderrTail: tail(stderr, STDERR_TAIL_CHARS),
        durationMs: Date.now() - start,
      });
    };

    const finishTimedOut = (): void => {
      if (settled) return;
      settled = true;
      try {
        child.stdout?.destroy();
      } catch {
        // Already gone.
      }
      try {
        child.stderr?.destroy();
      } catch {
        // Already gone.
      }
      cleanup();
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      resolve({
        code: null,
        timedOut: true,
        aborted: false,
        tooLarge: false,
        stdout,
        stderrTail: tail(stderr, STDERR_TAIL_CHARS),
        durationMs: Date.now() - start,
      });
    };

    const child = spawn(binary, args, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || abortRequested || tooLarge) return;
      // Count raw bytes before decoding; once over the cap, stop decoding
      // or appending that and subsequent chunks while termination is pending.
      stdoutBytes += chunk.length;
      if (stdoutBytes > opts.maxStdoutBytes) {
        tooLarge = true;
        if (timer) clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        if (child.pid !== undefined) killTree(child.pid);
        graceTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }, KILL_GRACE_MS);
        setTimeout(() => {
          if (!settled) finishTooLarge();
        }, KILL_GRACE_MS);
        return;
      }
      // Decode with StringDecoder so a multi-byte character split across
      // chunks is not garbled; only chunks within the cap are decoded.
      const text = stdoutDecoder.write(chunk);
      stdout += text;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += stderrDecoder.write(chunk);
      if (stderr.length > STDERR_TAIL_CHARS * 4) stderr = tail(stderr, STDERR_TAIL_CHARS * 4);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (abortRequested) {
        reject(new HadesAbortError());
        return;
      }
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      resolve({
        code: null,
        timedOut: false,
        aborted: false,
        tooLarge: false,
        spawnError: err.message,
        stdout,
        stderrTail: tail(stderr, STDERR_TAIL_CHARS),
        durationMs: Date.now() - start,
      });
    });

    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (abortRequested) {
        reject(new HadesAbortError());
        return;
      }
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (tooLarge) {
        resolve({
          code: null,
          timedOut,
          aborted: false,
          tooLarge: true,
          stdout: "",
          stderrTail: tail(stderr, STDERR_TAIL_CHARS),
          durationMs: Date.now() - start,
        });
        return;
      }
      if (timedOut) {
        resolve({
          code: null,
          timedOut: true,
          aborted: false,
          tooLarge: false,
          stdout,
          stderrTail: tail(stderr, STDERR_TAIL_CHARS),
          durationMs: Date.now() - start,
        });
        return;
      }
      if (code === null) {
        resolve({
          code: null,
          timedOut: false,
          aborted: false,
          tooLarge: false,
          spawnError: `could not run ${binary}`,
          stdout,
          stderrTail: tail(stderr, STDERR_TAIL_CHARS),
          durationMs: Date.now() - start,
        });
        return;
      }
      resolve({
        code,
        timedOut: false,
        aborted: false,
        tooLarge: false,
        stdout,
        stderrTail: tail(stderr, STDERR_TAIL_CHARS),
        durationMs: Date.now() - start,
      });
    });

    timer = setTimeout(() => {
      if (settled || tooLarge || abortRequested) return;
      timedOut = true;
      if (child.pid !== undefined) killTree(child.pid);
      graceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, KILL_GRACE_MS);
      // A worker that inherited stdout can keep the pipe open after the kill;
      // still end the run near the deadline instead of waiting for `close`.
      forceTimer = setTimeout(() => {
        if (!settled) finishTimedOut();
      }, KILL_GRACE_MS);
    }, opts.timeoutMs);

    function onAbort(): void {
      if (settled) return;
      abortRequested = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (child.pid !== undefined) killTree(child.pid);
      graceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        if (!settled) {
          settled = true;
          cleanup();
          reject(new HadesAbortError());
        }
      }, KILL_GRACE_MS);
    }

    opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
