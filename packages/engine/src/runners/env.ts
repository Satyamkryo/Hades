import os from "node:os";
import path from "node:path";
import type { OsvMode } from "./types.js";

/** Variables kept from the source environment (case-insensitive on Windows). */
const KEPT = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

const DEAD_PROXY = "http://127.0.0.1:9";

export interface ScannerEnvOpts {
  /** OSV-Scanner mode. `online` passes the user's proxy through; anything else uses the dead proxy. */
  osvMode?: OsvMode;
  platform?: NodeJS.Platform;
}

/** Default OSV offline database folder from the real environment (before redirection). */
function defaultOsvDbDir(source: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  // `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY` is the `{local_db_dir}` that holds
  // `osv-scalibr/` (`{local_db_dir}/osv-scalibr/...`). When unset, OSV-Scanner
  // falls back to `os.UserCacheDir()` (the platform cache base), so the
  // default here is the base itself — never a suffixed `osv-scanner` folder.
  if (platform === "win32") {
    const base = source["LOCALAPPDATA"] ?? "";
    if (base !== "") return base;
    return path.join(os.homedir(), "AppData", "Local");
  }
  if (platform === "darwin") {
    const home = source["HOME"] ?? os.homedir();
    return path.join(home, "Library", "Caches");
  }
  const xdg = source["XDG_CACHE_HOME"] ?? "";
  if (xdg !== "") return xdg;
  const home = source["HOME"] ?? os.homedir();
  return path.join(home, ".cache");
}

function setCaseInsensitive(
  out: NodeJS.ProcessEnv,
  name: string,
  value: string,
  platform: NodeJS.Platform,
): void {
  if (platform === "win32") {
    for (const key of Object.keys(out)) {
      if (key.toUpperCase() === name) delete out[key];
    }
  }
  out[name] = value;
}

/**
 * Build the environment for a Scanner run from an allowlist, so tokens,
 * `HADES_*`, `GIT_*` and Scanner config variables are dropped by construction.
 * Home, cache, config and temp folders point into the snapshot; the network is
 * dead except for OSV-Scanner in `online` mode.
 */
export function scannerEnv(
  source: NodeJS.ProcessEnv,
  snapshot: string,
  opts: ScannerEnvOpts = {},
): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const out: NodeJS.ProcessEnv = {};

  const isWin = platform === "win32";
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const hit = isWin ? KEPT.has(key.toUpperCase()) : KEPT.has(key);
    if (hit) out[key] = value;
  }

  const home = path.join(snapshot, "home");
  const tmp = path.join(snapshot, "tmp");
  out["HOME"] = home;
  out["USERPROFILE"] = home;
  out["APPDATA"] = path.join(home, "AppData", "Roaming");
  out["LOCALAPPDATA"] = path.join(home, "AppData", "Local");
  out["XDG_CONFIG_HOME"] = path.join(home, ".config");
  out["XDG_CACHE_HOME"] = path.join(home, ".cache");
  out["XDG_DATA_HOME"] = path.join(home, ".local", "share");
  out["TMP"] = tmp;
  out["TEMP"] = tmp;
  out["TMPDIR"] = tmp;

  if (opts.osvMode === "online") {
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) {
      const value = source[name];
      if (value !== undefined) out[name] = value;
    }
  } else {
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      setCaseInsensitive(out, name, DEAD_PROXY, platform);
    }
    setCaseInsensitive(out, "NO_PROXY", "", platform);
    setCaseInsensitive(out, "no_proxy", "", platform);
  }

  if (opts.osvMode === "offline") {
    const userDb = source["OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"];
    out["OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"] =
      userDb !== undefined && userDb !== "" ? userDb : defaultOsvDbDir(source, platform);
  }

  return out;
}
