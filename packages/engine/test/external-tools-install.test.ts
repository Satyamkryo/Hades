import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { appendFile, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTool } from "../src/external-tools/install.js";
import type { ToolManifest } from "../src/external-tools/manifest.js";
import { platformKey, type PlatformKey } from "../src/external-tools/platform.js";
import { checkInstalled, resetInstallCheckForTests } from "../src/external-tools/verify.js";
import { makeZip } from "./helpers/archives.js";

const dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "hades-install-"));
  dirs.push(d);
  return d;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function testManifest(zip: Buffer, platform: PlatformKey): ToolManifest {
  const program = platform === "win32-x64" || platform === "win32-arm64" ? "gitleaks.exe" : "gitleaks";
  return {
    tool: "gitleaks",
    version: "8.30.1",
    repo: "gitleaks/gitleaks",
    tag: "v8.30.1",
    assets: {
      [platform]: {
        file: "gitleaks_test.zip",
        size: zip.length,
        sha256: sha256(zip),
        kind: "zip",
        program,
        keep: [],
      },
    },
    licenceFiles: ["LICENSE"],
  };
}

describe("installTool", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("global fetch must not be called"));
    resetInstallCheckForTests();
  });
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    resetInstallCheckForTests();
    vi.restoreAllMocks();
  });

  it("installs through a fake fetch and reinstalls after the program is corrupted", async () => {
    const toolsDir = tempDir();
    const platform = platformKey() ?? ("win32-x64" as PlatformKey);
    const programBytes = Buffer.from("fake-gitleaks-program");
    const licenseBytes = Buffer.from("fake licence");
    const zip = makeZip([
      { name: platform.startsWith("win32") ? "gitleaks.exe" : "gitleaks", data: programBytes, method: 0 },
      { name: "LICENSE", data: licenseBytes, method: 0 },
      { name: "README.md", data: Buffer.from("not kept"), method: 0 },
    ]);
    const manifest = testManifest(zip, platform);
    const asset = manifest.assets[platform]!;
    const fakeFetch = (async () => new Response(zip as BodyInit, { status: 200, headers: { "content-length": String(zip.length) } })) as typeof fetch;

    const installed = await installTool(manifest, platform, { toolsDir, fetch: fakeFetch });
    expect(installed.ok).toBe(true);
    if (!installed.ok) return;
    const toolFolder = path.join(toolsDir, "gitleaks");
    expect((await readdir(toolFolder)).sort()).toEqual(["8.30.1"]);
    const versionFolder = path.join(toolFolder, "8.30.1");
    const names = (await readdir(versionFolder)).sort();
    expect(names).toContain(asset.program);
    expect(names).toContain(".hades-tool.json");
    expect(names).toContain("LICENSE");
    expect(names).not.toContain("README.md");
    expect(await readFile(installed.program)).toEqual(programBytes);

    // Corrupt the program: the next check in a fresh process state fails and
    // removes it, then an install puts a clean copy back.
    await appendFile(installed.program, "x");
    resetInstallCheckForTests();
    const checked = await checkInstalled("gitleaks", platform, { toolsDir, manifests: { opengrep: undefined, gitleaks: manifest, "osv-scanner": undefined } as never });
    expect(checked.ok).toBe(false);
    const reinstalled = await installTool(manifest, platform, { toolsDir, fetch: fakeFetch });
    expect(reinstalled.ok).toBe(true);
    if (!reinstalled.ok) return;
    expect(await readFile(reinstalled.program)).toEqual(programBytes);
  });
});
