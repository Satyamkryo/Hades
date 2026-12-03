import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scannerEnv } from "../src/runners/env.js";

let snap: string;
afterEach(() => {
  if (snap !== undefined) rmSync(snap, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("scannerEnv", () => {
  it("keeps PATH, drops tokens and config, and redirects home and temp into the snapshot", () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
    snap = mkdtempSync(path.join(os.tmpdir(), "hades-snap-"));
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      GITHUB_TOKEN: "t",
      HADES_LLM_API_KEY: "k",
      HADES_OPENGREP_PATH: "/x",
      GIT_DIR: "y",
      GITLEAKS_CONFIG: "z",
      SEMGREP_RULES: "auto",
      HOME: "/real/home",
    };
    const env = scannerEnv(source, snap);
    expect(env["PATH"]).toBe("/usr/bin:/bin");
    expect(env["GITHUB_TOKEN"]).toBeUndefined();
    expect(env["HADES_LLM_API_KEY"]).toBeUndefined();
    expect(env["HADES_OPENGREP_PATH"]).toBeUndefined();
    expect(env["GIT_DIR"]).toBeUndefined();
    expect(env["GITLEAKS_CONFIG"]).toBeUndefined();
    expect(env["SEMGREP_RULES"]).toBeUndefined();
    expect(env["HOME"]).toBe(path.join(snap, "home"));
    expect(env["USERPROFILE"]).toBe(path.join(snap, "home"));
    expect(env["APPDATA"]).toBe(path.join(snap, "home", "AppData", "Roaming"));
    expect(env["LOCALAPPDATA"]).toBe(path.join(snap, "home", "AppData", "Local"));
    expect(env["TMP"]).toBe(path.join(snap, "tmp"));
    expect(env["TEMP"]).toBe(path.join(snap, "tmp"));
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
