import { execFile } from "node:child_process";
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
 * Run one Scanner program: `execFile` with an argument array, no shell,
 * `windowsHide`, `detached` on POSIX, an own timer that kills the whole
 * process tree, a stdout cap and a 2,048-character stderr tail.
 * Abort rejects with `HadesAbortError` after the tree is gone.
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
    let timedOut = false;
    let tooLarge = false;
    let abortRequested = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const finishTooLarge = (): void => {
      if (settled) return;
      settled = true;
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

    const child = execFile(
      binary,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        maxBuffer: opts.maxStdoutBytes + 64 * 1024,
        ...(process.platform !== "win32" ? { detached: true } : {}),
      } as unknown as Record<string, unknown>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (error: any, stdoutText: any, stderrText: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (abortRequested) {
          reject(new HadesAbortError());
          return;
        }
        const combinedStderr = (stderrText ?? "") !== "" ? (stderrText as string) : stderr;
        if (tooLarge || (error !== null && error !== undefined && /maxbuffer/i.test(error.message))) {
          resolve({
            code: null,
            timedOut,
            aborted: false,
            tooLarge: true,
            stdout: "",
            stderrTail: tail(combinedStderr, STDERR_TAIL_CHARS),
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
            stdout: (stdoutText as string) ?? stdout,
            stderrTail: tail(combinedStderr, STDERR_TAIL_CHARS),
            durationMs: Date.now() - start,
          });
          return;
        }
        if (error !== null) {
          const err = error as NodeJS.ErrnoException & { code?: number | string };
          if (typeof err.code === "number") {
            // The program ran and exited non-zero: that is a result, not a spawn failure.
            // Scanners give non-zero exits their own meaning (OSV-Scanner exits 1 when it
            // finds vulnerabilities), so `spawnError` stays unset.
            resolve({
              code: err.code,
              timedOut: false,
              aborted: false,
              tooLarge: false,
              stdout: (stdoutText as string) ?? "",
              stderrTail: tail(combinedStderr, STDERR_TAIL_CHARS),
              durationMs: Date.now() - start,
            });
            return;
          }
          // Spawn failure (including ENOENT) or killed: no exit code.
          resolve({
            code: null,
            timedOut: false,
            aborted: false,
            tooLarge: false,
            spawnError: err.message,
            stdout: (stdoutText as string) ?? "",
            stderrTail: tail(combinedStderr, STDERR_TAIL_CHARS),
            durationMs: Date.now() - start,
          });
          return;
        }
        resolve({
          code: 0,
          timedOut: false,
          aborted: false,
          tooLarge: false,
          stdout: (stdoutText as string) ?? "",
          stderrTail: tail(combinedStderr, STDERR_TAIL_CHARS),
          durationMs: Date.now() - start,
        });
      },
    );

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || abortRequested) return;
      const text = chunk.toString("utf8");
      stdout += text;
      stdoutBytes += Buffer.byteLength(text, "utf8");
      if (!tooLarge && stdoutBytes > opts.maxStdoutBytes) {
        tooLarge = true;
        if (timer) clearTimeout(timer);
        if (child.pid !== undefined) killTree(child.pid);
        graceTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already gone; the execFile callback still ends the run.
          }
        }, KILL_GRACE_MS);
        // Resolve quickly without waiting for the full grace period when the
        // callback already fired; otherwise the callback resolves on exit.
        // If the child ignores the kill, fall back to the callback path.
        setTimeout(() => {
          if (!settled) finishTooLarge();
        }, KILL_GRACE_MS);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > STDERR_TAIL_CHARS * 4) stderr = tail(stderr, STDERR_TAIL_CHARS * 4);
    });
    child.on("error", () => {
      // Delivered through the execFile callback; nothing to do here.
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
    }, opts.timeoutMs);

    function onAbort(): void {
      if (settled) return;
      abortRequested = true;
      if (timer) clearTimeout(timer);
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
