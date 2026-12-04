import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runScanner } from "../src/runners/exec.js";

let dir: string;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("runScanner", () => {
  it("a Node child printing JSON returns code 0 and that stdout", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
    dir = mkdtempSync(path.join(os.tmpdir(), "hades-exec-"));
    const result = await runScanner(
      process.execPath,
      ["-e", "console.log(JSON.stringify({ok:true}))"],
      { cwd: dir, env: process.env, timeoutMs: 20_000, maxStdoutBytes: 32 * 1024 * 1024 },
    );
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.tooLarge).toBe(false);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true });
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("a child that exits non-zero returns its exit code and is not a spawn failure", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hades-exec-"));
    const result = await runScanner(
      process.execPath,
      ["-e", "console.log(JSON.stringify({found:1})); process.exit(1)"],
      { cwd: dir, env: process.env, timeoutMs: 20_000, maxStdoutBytes: 32 * 1024 * 1024 },
    );
    // OSV-Scanner exits 1 when it finds vulnerabilities; the run itself succeeded.
    expect(result.code).toBe(1);
    expect(result.spawnError).toBeUndefined();
    expect(result.timedOut).toBe(false);
    expect(JSON.parse(result.stdout)).toEqual({ found: 1 });
  });

  it("a timeout kills a child that spawned a grandchild, and both are gone", async () => {    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
    dir = mkdtempSync(path.join(os.tmpdir(), "hades-exec-"));
    const childPidFile = path.join(dir, "child.pid");
    const grandchildPidFile = path.join(dir, "grandchild.pid");
    writeFileSync(
      path.join(dir, "grandchild.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);`,
    );
    writeFileSync(
      path.join(dir, "parent.mjs"),
      `import { spawn } from "node:child_process";\nimport { writeFileSync as w } from "node:fs";\nw(${JSON.stringify(childPidFile)}, String(process.pid));\nspawn(process.execPath, [${JSON.stringify(path.join(dir, "grandchild.mjs"))}], { stdio: "ignore" });\nsetInterval(() => {}, 1000);`,
    );
    const result = await runScanner(
      process.execPath,
      [path.join(dir, "parent.mjs")],
      { cwd: dir, env: process.env, timeoutMs: 2500, maxStdoutBytes: 32 * 1024 * 1024 },
    );
    expect(result.timedOut).toBe(true);
    const childPid = Number(readFileSync(childPidFile, "utf8"));
    const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8"));
    for (let i = 0; i < 20 && (alive(childPid) || alive(grandchildPid)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(alive(childPid)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  }, 30_000);

  it("reassembles a multi-byte character split across stdout chunks", async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "hades-exec-"));
    const result = await runScanner(
      process.execPath,
      ["-e", "process.stdout.write(Buffer.from([0xF0])); setTimeout(()=>process.stdout.write(Buffer.from([0x9F,0x98,0x80])),50)"],
      { cwd: dir, env: process.env, timeoutMs: 20_000, maxStdoutBytes: 32 * 1024 * 1024 },
    );
    expect(result.code).toBe(0);
    expect(result.spawnError).toBeUndefined();
    expect(result.stdout).toBe("😀");
  });
});
