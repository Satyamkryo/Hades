import { mkdirSync, mkdtempSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HadesAbortError } from "../errors.js";
import { ensureTool } from "../external-tools/manager.js";
import type { ManagedTool, ToolManifest } from "../external-tools/manifest.js";
import { makeSecretRedactor } from "../secrets/redact.js";
import { scannerPathVariable, SCANNER_ENV_VAR, SCANNER_PROGRAM } from "./binary.js";
import { scannerEnv } from "./env.js";
import { runScanner } from "./exec.js";
import type { ScannerExec, ScannerName, ScannerSource } from "./types.js";
export type DetectStatus = "found" | "notInstalled" | "tooOld" | "failed";

export interface ScannerDetection {
  scanner: ScannerName;
  status: DetectStatus;
  version?: string;
  message?: string;
  installHint?: string;
}

export const MIN_VERSIONS: Record<ScannerName, string> = {
  opengrep: "2.1.0",
  gitleaks: "8.19.0",
  osv: "2.0.0",
};

export const INSTALL_HINTS: Record<ScannerName, string> = {
  opengrep:
    "Install Opengrep from https://github.com/opengrep/opengrep#installation, or set HADES_OPENGREP_PATH.",
  gitleaks:
    "Install gitleaks from https://github.com/gitleaks/gitleaks#installing, or set HADES_GITLEAKS_PATH.",
  osv: "Install OSV-Scanner from https://google.github.io/osv-scanner/installation/, or set HADES_OSV_SCANNER_PATH.",
};

const VERSION_ARGS: Record<ScannerName, string[]> = {
  opengrep: ["--version"],
  gitleaks: ["version"],
  osv: ["--version"],
};

const VERSION_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;

let cache = new Map<string, { at: number; result: ScannerDetection; exec: ScannerExec }>();

/** Forget cached detections so tests can change binaries or versions. */
export function resetDetectionCacheForTests(): void {
  cache = new Map();
}

/**
 * Skeleton snapshot for version probes: a fresh temp dir with the redirected
 * home and tmp folders created. Opengrep refuses to start when its home
 * folder does not exist (`Sys_error ... home: No such file or directory`),
 * so the probe env points at existing folders. Tokens, keys and `HADES_*`
 * still never pass: only the allowlisted variables reach the probe.
 */
let probeSnap: string | undefined;
function allowlistedProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (probeSnap === undefined) {
    probeSnap = mkdtempSync(path.join(os.tmpdir(), "hades-probe-"));
    mkdirSync(path.join(probeSnap, "home"), { recursive: true });
    mkdirSync(path.join(probeSnap, "tmp"), { recursive: true });
  }
  return scannerEnv(env, probeSnap, {});
}

function cacheKey(name: ScannerName, raw: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  // PATH lookup (`raw === ""`) and an explicit `HADES_*_PATH` are different
  // configurations and must not share a cache entry; PATH lookups must also
  // not reuse results across different search paths.
  const searchPath = raw !== "" ? raw : (env["PATH"] ?? "");
  return `${name}${raw}${platform}${searchPath}`;
}

function isExistingFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function parseVersion(stdout: string): string | undefined {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
  return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}` : undefined;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

export interface DetectDeps {
  exec?: ScannerExec;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  platform?: NodeJS.Platform;
}/**
 * Detect one Scanner: path variable only when set, otherwise the program on
 * `PATH`. Never throws except on abort; problems become a status.
 */
export async function detectScanner(
  name: ScannerName,
  deps: DetectDeps = {},
): Promise<ScannerDetection> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? runScanner;

  const variable = SCANNER_ENV_VAR[name];
  const raw = scannerPathVariable(name, env);
  const key = cacheKey(name, raw, platform, env);
  const cached = cache.get(key);
  if (cached !== undefined && cached.exec === exec && now() - cached.at < CACHE_TTL_MS) {
    return cached.result;
  }

  const store = (result: ScannerDetection): ScannerDetection => {
    cache.set(key, { at: now(), result, exec });
    return result;
  };
  // Version probes run with an allowlisted environment (PATH retained for
  // lookup/startup, secrets and HADES_* excluded), rooted at an existing
  // skeleton snapshot so Opengrep finds its home folder.
  const probeEnv = allowlistedProbeEnv(env);

  if (raw !== "") {
    const suffix = platform === "win32" ? " must be an absolute path to an existing .exe file" : " must be an absolute path to an existing file";
    if (!path.isAbsolute(raw) || !isExistingFile(raw)) {
      return store({ scanner: name, status: "failed", message: `${variable}${suffix}` });
    }
    if (platform === "win32" && !raw.toLowerCase().endsWith(".exe")) {
      return store({ scanner: name, status: "failed", message: `${variable}${suffix}` });
    }
    let result;
    try {
      result = await exec(raw, VERSION_ARGS[name], {
        cwd: os.tmpdir(),
        env: probeEnv,
        timeoutMs: VERSION_TIMEOUT_MS,
        maxStdoutBytes: 1024 * 1024,
      });
    } catch (error) {
      if (error instanceof HadesAbortError) throw error;
      return store({ scanner: name, status: "failed", message: `${variable} could not be run` });
    }
    if (result.spawnError !== undefined) {
      return store({ scanner: name, status: "failed", message: `${variable} could not be run` });
    }
    if (result.timedOut || result.tooLarge || result.code !== 0) {
      return store({ scanner: name, status: "failed", message: `${variable} could not be run` });
    }
    const version = parseVersion(result.stdout);
    if (version === undefined) {
      return store({ scanner: name, status: "failed", message: "could not read the version" });
    }
    if (compareVersions(version, MIN_VERSIONS[name]) < 0) {
      return store({
        scanner: name,
        status: "tooOld",
        version,
        message: `${name} ${version} is too old (minimum ${MIN_VERSIONS[name]})`,
        installHint: INSTALL_HINTS[name],
      });
    }
    return store({ scanner: name, status: "found", version });
  }

  const program = SCANNER_PROGRAM[name];
  let result;
  try {
    result = await exec(program, VERSION_ARGS[name], {
      cwd: os.tmpdir(),
      env: probeEnv,
      timeoutMs: VERSION_TIMEOUT_MS,
      maxStdoutBytes: 1024 * 1024,
    });
  } catch (error) {
    if (error instanceof HadesAbortError) throw error;
    return store({
      scanner: name,
      status: "failed",
      message: `could not run ${program}`,
      installHint: INSTALL_HINTS[name],
    });
  }
  if (result.spawnError !== undefined) {
    if (/ENOENT/i.test(result.spawnError)) {
      return store({
        scanner: name,
        status: "notInstalled",
        message: `${name} is not installed`,
        installHint: INSTALL_HINTS[name],
      });
    }
    return store({
      scanner: name,
      status: "failed",
      message: `could not run ${program}`,
      installHint: INSTALL_HINTS[name],
    });
  }
  if (result.timedOut || result.tooLarge || result.code !== 0) {
    return store({
      scanner: name,
      status: "failed",
      message: `could not run ${program}`,
      installHint: INSTALL_HINTS[name],
    });
  }
  const version = parseVersion(result.stdout);
  if (version === undefined) {
    return store({
      scanner: name,
      status: "failed",
      message: "could not read the version",
      installHint: INSTALL_HINTS[name],
    });
  }
  if (compareVersions(version, MIN_VERSIONS[name]) < 0) {
    return store({
      scanner: name,
      status: "tooOld",
      version,
      message: `${name} ${version} is too old (minimum ${MIN_VERSIONS[name]})`,
      installHint: INSTALL_HINTS[name],
    });
  }
  return store({ scanner: name, status: "found", version });
}

export type ResolveStatus = "found" | "notInstalled" | "tooOld" | "failed" | "downloading";

export interface ResolvedScanner {
  scanner: ScannerName;
  status: ResolveStatus;
  version?: string;
  message?: string;
  installHint?: string;
  /** Absolute binary to run (found only). */
  program?: string;
  source?: ScannerSource;
  /** The Managed copy was downloaded during this call. */
  downloaded?: boolean;
  /** Version of a too-old copy found on `PATH` while the Managed copy is used. */
  pathTooOld?: string;
  download?: { version: string; bytes: number; total: number; byOtherProcess: boolean };
}

export interface ResolveOpts extends DetectDeps {
  repoRoot: string;
  hadesHome?: string;
  fetch?: typeof fetch;
  downloadWaitMs?: number;
  /** Pinned manifests (tests only; production uses `MANIFESTS`). */
  manifests?: Record<ManagedTool, ToolManifest>;
  detect?: typeof detectScanner;
  signal?: AbortSignal;
  onProgress?: (bytes: number, total: number) => void;
}

function scannerTool(name: ScannerName): ManagedTool {
  return name === "osv" ? "osv-scanner" : name;
}

/**
 * Resolve one Scanner to a runnable copy: the `HADES_*_PATH` value only when
 * set, otherwise the program on `PATH`, otherwise the Managed copy (used when
 * present and checked; downloaded only when `HADES_AUTO_INSTALL=1`). A too-old copy on `PATH` falls back to the
 * Managed copy and reports `pathTooOld`. Never throws except on abort.
 */
export async function resolveScanner(
  name: ScannerName,
  opts: ResolveOpts,
): Promise<ResolvedScanner> {
  const env = opts.env ?? process.env;
  const detect = opts.detect ?? detectScanner;
  const redactor = makeSecretRedactor(env);
  const redact = (text: string): string => redactor.text(text);

  const raw = scannerPathVariable(name, env);
  if (raw !== "") {
    // A set path variable names the only copy that is ever used.
    const detection = await detect(name, { exec: opts.exec, env, now: opts.now, platform: opts.platform });
    if (detection.status === "found") {
      // `raw` was validated by detection; run that exact path, not a memoized command.
      return { scanner: name, status: "found", version: detection.version, program: raw, source: "env" };
    }
    return {
      scanner: name,
      status: detection.status === "tooOld" ? "tooOld" : detection.status,
      ...(detection.version !== undefined ? { version: detection.version } : {}),
      ...(detection.message !== undefined ? { message: redact(detection.message) } : {}),
      ...(detection.installHint !== undefined ? { installHint: detection.installHint } : {}),
    };
  }

  const pathCheck = await detect(name, { exec: opts.exec, env, now: opts.now, platform: opts.platform });
  let pathTooOld: string | undefined;
  if (pathCheck.status === "found") {
    return {
      scanner: name,
      status: "found",
      version: pathCheck.version,
      program: SCANNER_PROGRAM[name],
      source: "path",
    };
  }
  if (pathCheck.status === "tooOld") {
    pathTooOld = pathCheck.version;
  } else if (pathCheck.status === "failed") {
    return {
      scanner: name,
      status: "failed",
      ...(pathCheck.message !== undefined ? { message: redact(pathCheck.message) } : {}),
      installHint: INSTALL_HINTS[name],
    };
  }

  const ensured = await ensureTool(scannerTool(name), {
    repoRoot: opts.repoRoot,
    ...(opts.downloadWaitMs !== undefined ? { waitMs: opts.downloadWaitMs } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    env,
    ...(opts.hadesHome !== undefined ? { hadesHome: opts.hadesHome } : {}),
    ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
    ...(opts.manifests !== undefined ? { manifests: opts.manifests } : {}),
  });
  if (ensured.state === "downloading") {
    return {
      scanner: name,
      status: "downloading",
      version: ensured.version,
      download: {
        version: ensured.version,
        bytes: ensured.bytes,
        total: ensured.total,
        byOtherProcess: ensured.byOtherProcess,
      },
    };
  }
  if (ensured.state === "unavailable") {
    const failed = ensured.reason === "downloadFailed" || ensured.reason === "checksum" || ensured.reason === "notHadesFolder";
    return {
      scanner: name,
      status: failed ? "failed" : "notInstalled",
      ...(ensured.version !== undefined ? { version: ensured.version } : {}),
      message: redact(ensured.message),
      installHint: INSTALL_HINTS[name],
      ...(pathTooOld !== undefined ? { pathTooOld } : {}),
    };
  }
  // The Managed copy is checked before its first run: run the version
  // command against the downloaded program.
  const exec = opts.exec ?? runScanner;
  let versionResult;
  try {
    versionResult = await exec(ensured.program, VERSION_ARGS[name], {
      cwd: os.tmpdir(),
      env: allowlistedProbeEnv(env),
      timeoutMs: VERSION_TIMEOUT_MS,
      maxStdoutBytes: 1024 * 1024,
    });
  } catch (error) {
    if (error instanceof HadesAbortError) throw error;
    return {
      scanner: name,
      status: "failed",
      message: redact(`could not run the downloaded ${name}`),
      installHint: INSTALL_HINTS[name],
      ...(pathTooOld !== undefined ? { pathTooOld } : {}),
    };
  }
  if (versionResult.spawnError !== undefined) {
    return {
      scanner: name,
      status: "failed",
      message: redact(`could not run the downloaded ${name}`),
      installHint: INSTALL_HINTS[name],
      ...(pathTooOld !== undefined ? { pathTooOld } : {}),
    };
  }
  if (versionResult.timedOut || versionResult.tooLarge || versionResult.code !== 0) {
    return {
      scanner: name,
      status: "failed",
      message: redact(`could not run the downloaded ${name}`),
      installHint: INSTALL_HINTS[name],
      ...(pathTooOld !== undefined ? { pathTooOld } : {}),
    };
  }
  const version = parseVersion(versionResult.stdout);
  if (version === undefined) {
    return {
      scanner: name,
      status: "failed",
      message: redact("could not read the downloaded Scanner version"),
      installHint: INSTALL_HINTS[name],
      ...(pathTooOld !== undefined ? { pathTooOld } : {}),
    };
  }
  return {
    scanner: name,
    status: "found",
    version,
    program: ensured.program,
    source: "managed",
    downloaded: ensured.downloaded,
    ...(pathTooOld !== undefined ? { pathTooOld } : {}),
  };
}
