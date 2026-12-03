import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { externalToolsDir, resetExternalToolsDirForTests } from "../src/external-tools/folder.js";
import { MANIFESTS, type ManagedTool } from "../src/external-tools/manifest.js";
import { platformKey } from "../src/external-tools/platform.js";
import {
  autoInstall,
  externalToolsMirror,
  resetExternalToolsSettingsForTests,
} from "../src/external-tools/settings.js";
import { MIN_VERSIONS } from "../src/runners/detect.js";

const homes: string[] = [];

function tempHome(): string {
  const h = mkdtempSync(path.join(os.tmpdir(), "hades-home-"));
  homes.push(h);
  return h;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

describe("external tools manifest", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });
  afterEach(() => {
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
    resetExternalToolsDirForTests();
    resetExternalToolsSettingsForTests();
    vi.restoreAllMocks();
  });

  it("every manifest has a win32-x64 asset with a 64-hex SHA-256, a size above 0 and a version meeting the minimum", () => {
    const tools = Object.keys(MANIFESTS) as ManagedTool[];
    expect(tools.sort()).toEqual(["gitleaks", "opengrep", "osv-scanner"]);
    for (const tool of tools) {
      const manifest = MANIFESTS[tool];
      const asset = manifest.assets["win32-x64"];
      expect(asset, `${tool} has a win32-x64 asset`).toBeDefined();
      expect(asset!.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(asset!.size).toBeGreaterThan(0);
      expect(asset!.program.length).toBeGreaterThan(0);
      const minimum = tool === "opengrep" ? MIN_VERSIONS.opengrep : tool === "gitleaks" ? MIN_VERSIONS.gitleaks : MIN_VERSIONS.osv;
      expect(compareVersions(manifest.version, minimum)).toBeGreaterThanOrEqual(0);
      expect(platformKey("win32", "x64")).toBe("win32-x64");
    }
  });

  it("with no variables set the folder is <Hades home>/external-tools and downloads are off", () => {
    const home = tempHome();
    const env: NodeJS.ProcessEnv = {};
    expect(externalToolsDir(env, home)).toBe(path.join(home, "external-tools"));
    expect(autoInstall(env)).toEqual({ value: "off", problem: undefined });
    expect(autoInstall({ HADES_AUTO_INSTALL: "1" })).toEqual({ value: "on", problem: undefined });
    expect(autoInstall({ HADES_AUTO_INSTALL: "0" })).toEqual({ value: "off", problem: undefined });
    expect(autoInstall({ HADES_AUTO_INSTALL: "off" })).toEqual({ value: "off", problem: undefined });
    expect(autoInstall({ HADES_AUTO_INSTALL: "on" })).toEqual({ value: "off", problem: "invalidSetting" });
    expect(externalToolsMirror(env)).toEqual({ value: undefined, problem: undefined });
  });
});
