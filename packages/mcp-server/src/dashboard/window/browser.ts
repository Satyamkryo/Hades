import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Where the App window's browser can be, per platform. The first existing
 * file wins. Linux entries are looked up on `PATH`.
 */

const WINDOWS_CANDIDATES = [
  "Microsoft\\Edge\\Application\\msedge.exe",
  "Google\\Chrome\\Application\\chrome.exe",
];

const WINDOWS_ROOTS = ["ProgramFiles(x86)", "ProgramFiles", "LocalAppData"];

const MACOS_CANDIDATES = [
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

const LINUX_CANDIDATES = [
  "microsoft-edge",
  "microsoft-edge-stable",
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
];

export type ExistsFile = (file: string) => boolean;

/** Find Edge, else Chrome. Returns the executable path, or `undefined`. */
export function findBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: ExistsFile = existsSync,
): string | undefined {
  if (platform === "win32") {
    for (const rootName of WINDOWS_ROOTS) {
      const root = env[rootName];
      if (root === undefined || root === "") continue;
      for (const candidate of WINDOWS_CANDIDATES) {
        // `%LocalAppData%` holds Chrome but never Edge.
        if (rootName === "LocalAppData" && !candidate.includes("Chrome")) continue;
        const file = path.join(root, candidate);
        try {
          if (exists(file)) return file;
        } catch {
          // A failing check means "not there"; keep looking.
        }
      }
    }
    return undefined;
  }
  if (platform === "darwin") {
    for (const candidate of MACOS_CANDIDATES) {
      try {
        if (exists(candidate)) return candidate;
      } catch {
        // Keep looking.
      }
    }
    return undefined;
  }
  const pathVar = env["PATH"] ?? "";
  const dirs = pathVar.split(path.delimiter).filter((d) => d !== "");
  for (const candidate of LINUX_CANDIDATES) {
    for (const dir of dirs) {
      const file = path.join(dir, candidate);
      try {
        if (exists(file)) return file;
      } catch {
        // Keep looking.
      }
    }
  }
  return undefined;
}
