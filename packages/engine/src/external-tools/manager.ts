import path from "node:path";
import { HadesAbortError } from "../errors.js";
import { isInsideRepoFolder, externalToolsDir, resetExternalToolsDirForTests } from "./folder.js";
import { installTool, readMarker, versionDir } from "./install.js";
import { ALLOWED_DOWNLOAD_HOSTS, DOWNLOAD_WAIT_MS, MANIFESTS, type ManagedTool, type ToolManifest } from "./manifest.js";
import { platformKey } from "./platform.js";
import { autoInstall, AUTO_INSTALL_MESSAGE, externalToolsMirror, MIRROR_MESSAGE, resetExternalToolsSettingsForTests } from "./settings.js";
import { checkInstalled, resetInstallCheckForTests } from "./verify.js";
import { makeSecretRedactor } from "../secrets/redact.js";

export type EnsureUnavailableReason =
  | "off"
  | "invalidSetting"
  | "noAsset"
  | "insideRepo"
  | "downloadFailed"
  | "checksum"
  | "notHadesFolder";

export type EnsureResult =
  | { state: "ready"; program: string; version: string; downloaded: boolean }
  | { state: "downloading"; version: string; bytes: number; total: number; byOtherProcess: boolean }
  | { state: "unavailable"; version?: string; reason: EnsureUnavailableReason; message: string };

export interface EnsureOpts {
  repoRoot: string;
  waitMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  hadesHome?: string;
  fetch?: typeof fetch;
  now?: () => number;
  onProgress?: (bytes: number, total: number) => void;
  /** Pinned manifests (tests only; production uses `MANIFESTS`). */
  manifests?: Record<ManagedTool, ToolManifest>;
}

interface Job {
  promise: Promise<EnsureResult>;
  bytes: number;
  total: number;
  byOtherProcess: boolean;
  settled: Promise<void>;
  failedAt?: number;
  result?: EnsureResult;
}

const jobs = new Map<string, Job>();
let managerController = new AbortController();
/** Version folders already reinstalled once in this process (Requirement 26.7). */
const reinstalled = new Set<string>();

const FAILED_KEEP_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function jobKey(folder: string, tool: ManagedTool, version: string): string {
  return `${folder}|${tool}|${version}`;
}

/** Clear the job map and all memoised external-tools settings (tests only). */
export function resetExternalToolsForTests(): void {
  jobs.clear();
  reinstalled.clear();
  managerController = new AbortController();
  resetExternalToolsDirForTests();
  resetExternalToolsSettingsForTests();
  resetInstallCheckForTests();
}

function unavailable(
  reason: EnsureUnavailableReason,
  message: string,
  version?: string,
): EnsureResult {
  return version !== undefined ? { state: "unavailable", reason, message, version } : { state: "unavailable", reason, message };
}

/**
 * Ensure the Managed copy of `tool` is installed: one job per folder, tool
 * and version (a call with a running job joins it). The call waits at most
 * `waitMs` (default `DOWNLOAD_WAIT_MS`); its own signal only stops the wait,
 * while the job keeps running under the manager's own controller. A failed
 * job is kept 60 s so repeated calls report the same failure.
 */
export async function ensureTool(tool: ManagedTool, opts: EnsureOpts): Promise<EnsureResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? DOWNLOAD_WAIT_MS;
  const redactor = makeSecretRedactor(env);
  const redact = (text: string): string => redactor.text(text);

  const auto = autoInstall(env);
  if (auto.problem !== undefined) {
    return unavailable("invalidSetting", redact(`${AUTO_INSTALL_MESSAGE} (HADES_AUTO_INSTALL)`));
  }

  const manifest = (opts.manifests ?? MANIFESTS)[tool];
  const platform = platformKey();
  const asset = platform !== undefined ? manifest.assets[platform] : undefined;
  if (platform === undefined || asset === undefined) {
    if (auto.value === "off") {
      return unavailable("off", "automatic Scanner downloads are off (set HADES_AUTO_INSTALL=1 to allow them)", manifest.version);
    }
    return unavailable("noAsset", `no ${tool} release for this platform`, manifest.version);
  }

  const folder = externalToolsDir(env, opts.hadesHome);
  const key = jobKey(folder, tool, manifest.version);
  // Check the per-tool directory (not only the base folder) so an existing
  // symlink at `<tools>/<tool>` cannot redirect lock writes into the Repo.
  if (isInsideRepoFolder(folder, opts.repoRoot) || isInsideRepoFolder(path.join(folder, tool), opts.repoRoot)) {
    if (auto.value === "off") {
      return unavailable("off", "automatic Scanner downloads are off (set HADES_AUTO_INSTALL=1 to allow them)", manifest.version);
    }
    return unavailable("insideRepo", "automatic Scanner downloads are off: the External tools folder is inside the Repo being scanned", manifest.version);
  }

  // Downloads are opt-in, but a Managed copy that is already installed and passes its
  // checks is still used when automatic downloads are off.
  if (auto.value === "off") {
    const installed = await checkInstalled(tool, platform, {
      toolsDir: folder,
      ...(opts.manifests !== undefined ? { manifests: opts.manifests } : {}),
    });
    if (installed.ok) {
      return { state: "ready", program: installed.program, version: manifest.version, downloaded: false };
    }
    return unavailable("off", "automatic Scanner downloads are off (set HADES_AUTO_INSTALL=1 to allow them)", manifest.version);
  }

  const mirror = externalToolsMirror(env);
  if (mirror.problem !== undefined) {
    return unavailable("invalidSetting", redact(`${MIRROR_MESSAGE} (HADES_EXTERNAL_TOOLS_MIRROR)`));
  }

  const existing = jobs.get(key);
  if (existing?.result !== undefined && existing.failedAt !== undefined) {
    if (now() - existing.failedAt < FAILED_KEEP_MS) return existing.result;
    jobs.delete(key);
  }

  let job = jobs.get(key);
  if (job?.result?.state === "ready") {
    // A completed ready result is not proof the managed copy still exists:
    // verify it and start a replacement download when it is missing. An
    // existing copy is reused with `downloaded: false`.
    const installed = await checkInstalled(tool, platform, {
      toolsDir: folder,
      ...(opts.manifests !== undefined ? { manifests: opts.manifests } : {}),
    });
    if (installed.ok) {
      return { state: "ready", program: installed.program, version: manifest.version, downloaded: false };
    }
    // Another call may have replaced the job while `checkInstalled` ran: only
    // drop the job we checked, and join the replacement instead of starting
    // a new one.
    if (jobs.get(key) === job) {
      jobs.delete(key);
      job = undefined;
    } else {
      job = jobs.get(key);
    }
  }
  if (job === undefined) {
    job = startJob(tool, manifest.version, folder, opts, env);
    jobs.set(key, job);
  }
  return waitForJob(job, manifest.version, waitMs, now, opts.signal);
}

function startJob(
  tool: ManagedTool,
  version: string,
  folder: string,
  opts: EnsureOpts,
  env: NodeJS.ProcessEnv,
): Job {
  const manifest = (opts.manifests ?? MANIFESTS)[tool];
  const platform = platformKey()!;
  const asset = manifest.assets[platform]!;
  const redactor = makeSecretRedactor(env);
  const job: Job = {
    promise: Promise.resolve(undefined as never),
    bytes: 0,
    total: asset.size,
    byOtherProcess: false,
    settled: Promise.resolve(),
  };
  let resolveSettled!: () => void;
  job.settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  job.promise = (async (): Promise<EnsureResult> => {
    try {
      // A present, checked copy is used as-is (still downloaded on demand).
      const checked = await checkInstalled(tool, platform, { toolsDir: folder, manifests: opts.manifests });
      if (checked.ok) {
        const result: EnsureResult = { state: "ready", program: checked.program, version, downloaded: false };
        job.result = result;
        return result;
      }
      const key = jobKey(folder, tool, version);
      // A missing managed copy is a first install, not a repair: it must not
      // consume the one-repair allowance. Only a corrupt existing copy does,
      // and only when replacement actually begins (a cached reuse via
      // installTool must not consume it).
      const owned = await readMarker(versionDir(folder, tool, version)).catch(() => undefined);
      if (owned !== undefined && reinstalled.has(key)) {
        const result: EnsureResult = {
          state: "unavailable",
          reason: "downloadFailed",
          message: redactor.text("the Managed copy failed its check after install"),
          version,
        };
        job.result = result;
        job.failedAt = (opts.now ?? Date.now)();
        return result;
      }
      const mirror = externalToolsMirror(env);
      const installed = await installTool(manifest, platform, {
        toolsDir: folder,
        ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
        signal: managerController.signal,
        onBytes: (bytes, total) => {
          job!.bytes = bytes;
          job!.total = total;
          try {
            opts.onProgress?.(bytes, total);
          } catch {
            // progress listeners never fail the install
          }
        },
        ...(opts.now !== undefined ? { now: opts.now } : {}),
        ...(mirror.value !== undefined ? { mirror: mirror.value } : {}),
        onWaiting: () => {
          job!.byOtherProcess = true;
        },
      });
      if (!installed.ok) {
        // Replacement of an invalid copy began: consume the one-repair
        // allowance even when the download failed (cached hits never reach
        // here; installTool returns ok:true with cached:true for those).
        if (owned !== undefined) reinstalled.add(key);
        const reason = installed.reason;
        const result: EnsureResult = {
          state: "unavailable",
          reason,
          message: redactor.text(installed.message),
          version,
        };
        job.result = result;
        job.failedAt = (opts.now ?? Date.now)();
        return result;
      }
      // A fresh install over an invalid copy consumes the allowance; a cached
      // reuse does not.
      if (!installed.cached && owned !== undefined) reinstalled.add(key);
      const rechecked = await checkInstalled(tool, platform, { toolsDir: folder, manifests: opts.manifests });
      if (!rechecked.ok) {
        const result: EnsureResult = {
          state: "unavailable",
          reason: "downloadFailed",
          message: redactor.text("the Managed copy failed its check after install"),
          version,
        };
        job.result = result;
        job.failedAt = (opts.now ?? Date.now)();
        return result;
      }
      const result: EnsureResult = { state: "ready", program: rechecked.program, version, downloaded: !installed.cached };
      job.result = result;
      return result;
    } catch (error) {
      if (error instanceof HadesAbortError || (error instanceof Error && error.name === "AbortError")) {
        const result: EnsureResult = {
          state: "unavailable",
          reason: "downloadFailed",
          message: "the download was aborted",
          version,
        };
        job.result = result;
        job.failedAt = (opts.now ?? Date.now)();
        return result;
      }
      const result: EnsureResult = {
        state: "unavailable",
        reason: "downloadFailed",
        message: redactor.text(error instanceof Error ? error.message : String(error)),
        version,
      };
      job.result = result;
      job.failedAt = (opts.now ?? Date.now)();
      return result;
    } finally {
      resolveSettled();
    }
  })();
  return job;
}

async function waitForJob(
  job: Job,
  version: string,
  waitMs: number,
  now: () => number,
  signal?: AbortSignal,
): Promise<EnsureResult> {
  const deadline = now() + Math.max(0, waitMs);
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      return { state: "downloading", version, bytes: job.bytes, total: job.total, byOtherProcess: job.byOtherProcess };
    }
    let settled = false;
    await Promise.race([job.settled.then(() => true), sleep(Math.min(50, remaining)).then(() => false)]).then(
      (value) => {
        settled = value;
      },
    );
    if (settled) return job.result ?? { state: "downloading", version, bytes: job.bytes, total: job.total, byOtherProcess: job.byOtherProcess };
    if (signal?.aborted) {
      return { state: "downloading", version, bytes: job.bytes, total: job.total, byOtherProcess: job.byOtherProcess };
    }
  }
}

/**
 * Abort every running download and wait until each job's `.part` and staging
 * entries are deleted and its lock released. The Server calls it on shutdown;
 * tests call it in `afterEach`.
 */
export async function abortExternalToolDownloads(): Promise<void> {
  managerController.abort();
  const running = [...jobs.values()];
  await Promise.all(running.map((job) => job.settled.catch(() => undefined)));
  jobs.clear();
  managerController = new AbortController();
}

export { ALLOWED_DOWNLOAD_HOSTS, DOWNLOAD_WAIT_MS };
