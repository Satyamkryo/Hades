import { rm } from "node:fs/promises";
import { MANIFESTS, type ManagedTool, type ToolManifest } from "./manifest.js";
import { installedProgram, readMarker, versionDir } from "./install.js";
import type { PlatformKey } from "./platform.js";
import { sha256File } from "./archive.js";

export type CheckResult = { ok: true; program: string } | { ok: false; reason: string };

const checked = new Set<string>();

/** Forget per-process check state so tests start fresh. */
export function resetInstallCheckForTests(): void {
  checked.clear();
}

/**
 * Check a Managed copy before its first run in each process: the marker must
 * parse and match the manifest, and the program's SHA-256 must match it. A
 * failed check deletes that version folder (it holds a marker). Successes are
 * remembered for the process; the manager reinstalls at most once per process.
 */
export async function checkInstalled(
  tool: ManagedTool,
  platform: PlatformKey,
  opts: { toolsDir: string; manifests?: Record<ManagedTool, ToolManifest> },
): Promise<CheckResult> {
  const manifest = (opts.manifests ?? MANIFESTS)[tool];
  const asset = manifest.assets[platform];
  if (asset === undefined) return { ok: false, reason: `no ${tool} release for this platform` };
  const dir = versionDir(opts.toolsDir, tool, manifest.version);
  const key = `${opts.toolsDir}|${tool}|${manifest.version}`;
  const marker = await readMarker(dir);
  const program = installedProgram(opts.toolsDir, tool, manifest.version, asset);
  const valid =
    marker !== undefined &&
    marker.tool === tool &&
    marker.version === manifest.version &&
    marker.platform === platform &&
    marker.asset === asset.file &&
    marker.assetSha256 === asset.sha256 &&
    (await sha256File(program).catch(() => undefined)) === marker.programSha256;
  if (valid) {
    checked.add(key);
    return { ok: true, program };
  }
  if (marker !== undefined) {
    // A bad install is removed; the manager installs it again (once per process).
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { ok: false, reason: "the Managed copy failed its check and was removed" };
}

export { checked as checkedInstallsForTests };
