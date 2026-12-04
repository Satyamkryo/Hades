import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  abortExternalToolDownloads,
  ensureTool,
  resetExternalToolsForTests,
} from "../src/external-tools/manager.js";
import type { ToolManifest } from "../src/external-tools/manifest.js";
import { platformKey, type PlatformKey } from "../src/external-tools/platform.js";
import { makeZip } from "./helpers/archives.js";

const dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "hades-manager-"));
  dirs.push(d);
  return d;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("ensureTool", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("global fetch must not be called"));
    resetExternalToolsForTests();
  });
  afterEach(async () => {
    await abortExternalToolDownloads();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    resetExternalToolsForTests();
    vi.restoreAllMocks();
  });

  it("a slow download reports downloading, joins, then is ready; fetch runs once", async () => {
    const home = tempDir();
    const repo = tempDir();
    const platform = platformKey() ?? ("win32-x64" as PlatformKey);
    const program = platform.startsWith("win32") ? "gitleaks.exe" : "gitleaks";
    const zip = makeZip([{ name: program, data: Buffer.from("fake-program"), method: 0 }]);
    const manifests = {
      opengrep: undefined,
      gitleaks: {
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
        licenceFiles: [],
      } as ToolManifest,
      "osv-scanner": undefined,
    } as unknown as Record<"opengrep" | "gitleaks" | "osv-scanner", ToolManifest>;
    let calls = 0;
    const fakeFetch = (async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 300));
      return new Response(zip as BodyInit, { status: 200, headers: { "content-length": String(zip.length) } });
    }) as typeof fetch;
    const env: NodeJS.ProcessEnv = { HADES_AUTO_INSTALL: "1" };
    const opts = { repoRoot: repo, waitMs: 50, env, hadesHome: home, fetch: fakeFetch, manifests };

    const first = await ensureTool("gitleaks", opts);
    expect(first.state).toBe("downloading");
    const second = await ensureTool("gitleaks", opts);
    expect(second.state).toBe("downloading");
    // Wait for the background job, then the same copy is ready. A later call
    // re-verifies the completed copy and reuses it, so it reports no new download.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const third = await ensureTool("gitleaks", { ...opts, waitMs: 5000 });
    expect(third.state).toBe("ready");
    if (third.state === "ready") expect(third.downloaded).toBe(false);
    expect(calls).toBe(1);

    // Downloads off (the default) still uses the Managed copy just installed, without fetching.
    const off = await ensureTool("gitleaks", { ...opts, env: {}, waitMs: 5000 });
    expect(off.state).toBe("ready");
    if (off.state === "ready") expect(off.downloaded).toBe(false);
    expect(calls).toBe(1);
  });

  it("downloads are off unless HADES_AUTO_INSTALL=1, without calling fetch", async () => {
    const home = tempDir();
    const repo = tempDir();
    let calls = 0;
    const fakeFetch = (async (): Promise<Response> => {
      calls += 1;
      return new Response("x", { status: 200 });
    }) as typeof fetch;
    for (const env of [{}, { HADES_AUTO_INSTALL: "off" }, { HADES_AUTO_INSTALL: "0" }]) {
      const result = await ensureTool("gitleaks", { repoRoot: repo, env, hadesHome: home, fetch: fakeFetch });
      expect(result.state).toBe("unavailable");
      if (result.state === "unavailable") expect(result.reason).toBe("off");
    }
    const invalid = await ensureTool("gitleaks", {
      repoRoot: repo,
      env: { HADES_AUTO_INSTALL: "on" },
      hadesHome: home,
      fetch: fakeFetch,
    });
    expect(invalid.state).toBe("unavailable");
    if (invalid.state === "unavailable") expect(invalid.reason).toBe("invalidSetting");
    expect(calls).toBe(0);
  });
});
