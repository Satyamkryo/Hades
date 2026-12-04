import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { HadesAbortError } from "../errors.js";
import { removeInstallLeftovers, sha256File, unpack } from "./archive.js";
import { downloadAsset } from "./fetch-asset.js";
import { releaseLock, touchLock, tryAcquireLock, LOCK_HEARTBEAT_MS, LOCK_POLL_MS } from "./lock.js";
import type { ManagedTool, ToolAsset, ToolManifest } from "./manifest.js";
import { releaseUrl } from "./manifest.js";
import type { PlatformKey } from "./platform.js";

export const MARKER_SCHEMA_VERSION = 1;

const markerSchema = z
  .object({
    schemaVersion: z.literal(1),
    tool: z.string(),
    version: z.string(),
    platform: z.string(),
    asset: z.string(),
    assetSha256: z.string(),
    program: z.string(),
    programSha256: z.string(),
    installedAt: z.string(),
  })
  .strict();

export type ToolMarker = z.infer<typeof markerSchema>;

const RENAME_TRIES = 5;
const RENAME_WAIT_MS = 50;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HadesAbortError();
}

export function versionDir(toolsDir: string, tool: ManagedTool, version: string): string {
  return path.join(toolsDir, tool, version);
}

export function toolDir(toolsDir: string, tool: ManagedTool): string {
  return path.join(toolsDir, tool);
}

function programName(asset: ToolAsset): string {
  return asset.program.split(/[/\\]/).pop()!;
}

async function keepFilesPresent(dir: string, asset: ToolAsset): Promise<boolean> {
  for (const name of asset.keep) {
    try {
      const st = await stat(path.join(dir, ...name.split(/[/\\]/)));
      if (!st.isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function installedProgram(toolsDir: string, tool: ManagedTool, version: string, asset: ToolAsset): string {
  return path.join(versionDir(toolsDir, tool, version), programName(asset));
}

/** Read and validate the marker of an installed version. */
export async function readMarker(dir: string): Promise<ToolMarker | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(dir, ".hades-tool.json"), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const result = markerSchema.safeParse(parsed);
  return result.success ? result.data : undefined;
}

export type InstallOutcome =
  | { ok: true; program: string; versionDir: string; cached: boolean }
  | { ok: false; reason: "downloadFailed" | "checksum" | "notHadesFolder"; message: string };

export interface InstallOpts {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  onBytes?: (bytes: number, total: number) => void;
  now?: () => number;
  mirror?: string;
  onWaiting?: () => void;
  pollMs?: number;
  heartbeatMs?: number;
}

/**
 * Install one pinned Scanner copy: take the cross-process lock (waiting on
 * another process's lock; stale locks taken over), re-check the marker, clean
 * leftovers, download, unpack into `.staging-*`, hash the program, write the
 * marker last, rename into place with retries, remove older marked versions.
 * A `<version>/` folder with no marker is `notHadesFolder`: nothing removed.
 */
export async function installTool(
  manifest: ToolManifest,
  platform: PlatformKey,
  opts: InstallOpts & { toolsDir: string },
): Promise<InstallOutcome> {
  const asset = manifest.assets[platform];
  if (asset === undefined) {
    return { ok: false, reason: "downloadFailed", message: `no ${manifest.tool} release for this platform` };
  }
  const dir = toolDir(opts.toolsDir, manifest.tool);
  const target = versionDir(opts.toolsDir, manifest.tool, manifest.version);
  const now = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? LOCK_POLL_MS;
  const heartbeatMs = opts.heartbeatMs ?? LOCK_HEARTBEAT_MS;

  // Wait for the lock (another process may be installing).
  for (;;) {
    throwIfAborted(opts.signal);
    if (await tryAcquireLock(dir, now())) break;
    opts.onWaiting?.();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, pollMs);
      if (opts.signal !== undefined) {
        if (opts.signal.aborted) {
          clearTimeout(timer);
          reject(new HadesAbortError());
          return;
        }
        opts.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new HadesAbortError());
        }, { once: true });
      }
    }).catch((error) => {
      throw error;
    });
  }

  const heartbeat = setInterval(() => {
    void touchLock(dir, now());
  }, heartbeatMs);
  try {
    // Re-check while holding the lock: another process may have installed it
    // while we waited. A stale check from before the lock is re-verified here;
    // a still-failing owned copy is removed, unmarked folders are left alone.
    const existing = await readMarker(target);
    if (existing !== undefined) {
      if (markerMatches(existing, manifest, platform, asset)) {
        const program = installedProgram(opts.toolsDir, manifest.tool, manifest.version, asset);
        const digest = await sha256File(program).catch(() => undefined);
        if (digest === existing.programSha256 && (await keepFilesPresent(target, asset))) {
          return { ok: true, program, versionDir: target, cached: true };
        }
      }
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
    await removeInstallLeftovers(dir);
    // A version folder with no marker is not ours: refuse, remove nothing.
    let targetExists = false;
    try {
      const names = await readdir(target);
      void names;
      targetExists = true;
    } catch {
      targetExists = false;
    }
    if (targetExists && (await readMarker(target)) === undefined) {
      return { ok: false, reason: "notHadesFolder", message: "the install folder is not a Hades install and was left alone" };
    }

    const url = releaseUrl(manifest, asset, opts.mirror);
    const part = path.join(dir, `.download-${process.pid}-${randomHex()}.part`);
    const downloaded = await downloadAsset(url, asset, part, {
      ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      ...(opts.onBytes !== undefined ? { onBytes: opts.onBytes } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    if (!downloaded.ok) {
      return { ok: false, reason: downloaded.reason, message: downloaded.message };
    }
    const staging = path.join(dir, `.staging-${process.pid}-${randomHex()}`);
    try {
      await mkdir(staging, { recursive: true });
      await unpack(part, { kind: asset.kind, program: asset.program, keep: asset.keep, licenceFiles: manifest.licenceFiles }, staging);
      if (!(await keepFilesPresent(staging, asset))) {
        throw new Error("the downloaded archive is missing a required file and was refused");
      }
      const programInStaging = path.join(staging, ...asset.program.split(/[/\\]/));
      const digest = await sha256File(programInStaging);
      const marker: ToolMarker = {
        schemaVersion: 1,
        tool: manifest.tool,
        version: manifest.version,
        platform,
        asset: asset.file,
        assetSha256: asset.sha256,
        program: programName(asset),
        programSha256: digest,
        installedAt: new Date(now()).toISOString(),
      };
      await writeFile(path.join(staging, ".hades-tool.json"), JSON.stringify(marker), { flag: "wx" });
      await mkdir(path.dirname(target), { recursive: true });
      let renamed = false;
      for (let attempt = 1; ; attempt++) {
        try {
          await rename(staging, target);
          renamed = true;
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const retry = code === "EPERM" || code === "EBUSY" || code === "EACCES";
          if (!retry || attempt >= RENAME_TRIES) throw error;
          await sleep(RENAME_WAIT_MS);
        }
      }
      void renamed;
      // Remove only recognized, marked version folders that are strictly
      // older than the just-installed `manifest.version`. Newer versions and
      // unrecognized directory names are preserved.
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names) {
        if (name === manifest.version || name.startsWith(".")) continue;
        const other = path.join(dir, name);
        const marker = await readMarker(other);
        if (
          marker !== undefined &&
          marker.tool === manifest.tool &&
          marker.version === name &&
          isOlderVersion(marker.version, manifest.version)
        ) {
          await rm(other, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      await rm(part, { force: true }).catch(() => undefined);
    }
    const program = installedProgram(opts.toolsDir, manifest.tool, manifest.version, asset);
    return { ok: true, program, versionDir: target, cached: false };
  } catch (error) {
    if (error instanceof HadesAbortError) throw error;
    return { ok: false, reason: "downloadFailed", message: error instanceof Error ? error.message : String(error) };
  } finally {
    clearInterval(heartbeat);
    await releaseLock(dir);
  }
}

function markerMatches(marker: ToolMarker, manifest: ToolManifest, platform: PlatformKey, asset: ToolAsset): boolean {
  return (
    marker.tool === manifest.tool &&
    marker.version === manifest.version &&
    marker.platform === platform &&
    marker.asset === asset.file &&
    marker.assetSha256 === asset.sha256 &&
    marker.program === programName(asset)
  );
}

/** Parse a dot-separated numeric version; undefined when unrecognized. */
function parseDotVersion(version: string): number[] | undefined {
  const parts = version.split(".");
  if (parts.length === 0) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined;
    nums.push(Number(part));
  }
  return nums;
}

/** True only when `candidate` is a recognized version strictly older than `current`. */
function isOlderVersion(candidate: string, current: string): boolean {
  const a = parseDotVersion(candidate);
  const b = parseDotVersion(current);
  if (a === undefined || b === undefined) return false;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av < bv) return true;
    if (av > bv) return false;
  }
  return false;
}

function randomHex(): string {
  return randomBytes(4).toString("hex");
}
