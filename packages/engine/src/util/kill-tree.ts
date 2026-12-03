import { spawn } from "node:child_process";

/** Kill the child and all its descendants. */
export function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      // /T = include child processes, /F = force.
      const k = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      k.on("error", () => {});
    } else {
      // Negative pid signals the whole process group (child is its leader via `detached`).
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // Already gone.
  }
}
