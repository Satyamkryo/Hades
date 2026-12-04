import { stat } from "node:fs/promises";
import path from "node:path";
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
 * parse and match the manifest, and the program's SHA-256 must match it.
 * Read-only: a failed check never deletes anything; the manager or the
 * installer removes a corrupt owned copy while holding the install lock.
 * Successes are remembered for the process; the manager reinstalls at most
 * once per process.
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
  const markerOk =
    marker !== undefined &&
    marker.tool === tool &&
    marker.version === manifest.version &&
    marker.platform === platform &&
    marker.asset === asset.file &&
    marker.assetSha256 === asset.sha256 &&
    (await sha256File(program).catch(() => undefined)) === marker.programSha256;
  if (markerOk) {
    for (const name of asset.keep) {
      try {
        const st = await stat(path.join(dir, ...name.split(/[/\\]/)));
        if (!st.isFile()) return { ok: false, reason: "the Managed copy failed its check and was removed" };
      } catch {
        return { ok: false, reason: "the Managed copy failed its check and was removed" };
      }
    }
    // licenceFiles stay optional: missing licences do not fail the check.
    checked.add(key);
    return { ok: true, program };
  }
  return { ok: false, reason: "the Managed copy failed its check and was removed" };
}

export { checked as checkedInstallsForTests };
