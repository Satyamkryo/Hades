import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HadesConfigError } from "../src/errors.js";
import { gitBinary, resetGitBinaryForTests } from "../src/git/binary.js";
import { runGit } from "../src/git/exec.js";

// Wrap the real execFile so a test can see which program runGit started.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const original = process.env["HADES_GIT_PATH"];
const tempDirs: string[] = [];

function makeTemp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hades-gitbin-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  delete process.env["HADES_GIT_PATH"];
  resetGitBinaryForTests();
  vi.mocked(execFile).mockClear();
});

afterEach(() => {
  if (original === undefined) delete process.env["HADES_GIT_PATH"];
  else process.env["HADES_GIT_PATH"] = original;
  resetGitBinaryForTests();
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

describe("gitBinary", () => {
  it("is git on PATH when HADES_GIT_PATH is unset or blank", () => {
    expect(gitBinary()).toBe("git");
    resetGitBinaryForTests();
    process.env["HADES_GIT_PATH"] = "   ";
    expect(gitBinary()).toBe("git");
  });

  it("is the value when it is an absolute path to an existing file", () => {
    process.env["HADES_GIT_PATH"] = `  ${process.execPath}  `;
    expect(gitBinary()).toBe(process.execPath);
  });

  it("rejects a relative path, naming the variable", () => {
    process.env["HADES_GIT_PATH"] = path.join("bin", "git");
    expect(() => gitBinary()).toThrow(HadesConfigError);
    expect(() => gitBinary()).toThrow(/HADES_GIT_PATH/);
  });

  it("rejects an absolute path that does not exist", () => {
    process.env["HADES_GIT_PATH"] = path.join(makeTemp(), "no-such-git.exe");
    expect(() => gitBinary()).toThrow(HadesConfigError);
    expect(() => gitBinary()).toThrow(/HADES_GIT_PATH/);
  });

  it("rejects a directory", () => {
    process.env["HADES_GIT_PATH"] = makeTemp();
    expect(() => gitBinary()).toThrow(HadesConfigError);
    expect(() => gitBinary()).toThrow(/HADES_GIT_PATH/);
  });

  it("reads the variable once and memoises the result", () => {
    process.env["HADES_GIT_PATH"] = process.execPath;
    expect(gitBinary()).toBe(process.execPath);
    process.env["HADES_GIT_PATH"] = path.join("relative", "git");
    expect(gitBinary()).toBe(process.execPath);

    resetGitBinaryForTests();
    expect(() => gitBinary()).toThrow(HadesConfigError);
    process.env["HADES_GIT_PATH"] = process.execPath;
    expect(() => gitBinary()).toThrow(HadesConfigError); // the error is memoised too
  });
});

describe("runGit and the git binary", () => {
  it("starts the configured program through execFile with an argument array", async () => {
    process.env["HADES_GIT_PATH"] = process.execPath;
    const result = await runGit(makeTemp(), ["--version"], { allowFail: true });
    const calls = vi.mocked(execFile).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe(process.execPath);
    expect(calls[0]![1]).toEqual(["--version"]);
    expect(result.stdout.trim()).toBe(process.version);
  });

  it("starts git from PATH when the variable is unset", async () => {
    await runGit(makeTemp(), ["--version"]);
    expect(vi.mocked(execFile).mock.calls[0]![0]).toBe("git");
  });

  it("rejects with HadesConfigError before spawning anything when the variable is invalid", async () => {
    process.env["HADES_GIT_PATH"] = path.join("relative", "git");
    await expect(runGit(makeTemp(), ["--version"])).rejects.toThrow(HadesConfigError);
    await expect(runGit(makeTemp(), ["--version"])).rejects.toThrow(/HADES_GIT_PATH/);
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });
});

describe("git is spawned in one place", () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return sourceFiles(full);
      return full.endsWith(".ts") ? [full] : [];
    });
  }

  it("finds no execFile or spawn of a literal git program in src/", () => {
    const srcDir = path.resolve(import.meta.dirname, "..", "src");
    const spawnOfGit = /\b(?:execFile|execFileSync|spawn|spawnSync)\s*(?:<[^>]*>)?\(\s*["'`]git(?:\.exe)?["'`]/;
    const offenders = sourceFiles(srcDir).filter((file) =>
      spawnOfGit.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("keeps execFile only in src/git/exec.ts; runners/exec.ts uses spawn for process-group isolation", () => {
    const srcDir = path.resolve(import.meta.dirname, "..", "src");
    const users = sourceFiles(srcDir)
      .filter((file) => /\bexecFile(?:Sync)?\s*\(/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(srcDir, file).split(path.sep).join("/"))
      .sort();
    // git/exec.ts runs git; runners/exec.ts runs the Scanner programs via
    // spawn (documented `detached`, arg array, no shell) by design.
    expect(users).toEqual(["git/exec.ts"]);
    const runnerText = readFileSync(path.resolve(srcDir, "runners", "exec.ts"), "utf8");
    expect(runnerText).toMatch(/\bspawn\s*\(/);
    expect(runnerText).not.toMatch(/\bexecFile\s*\(/);
    expect(runnerText).toMatch(/detached/);
    expect(runnerText).toMatch(/shell:\s*false/);
  });
  it("never runs git from src/runners/exec.ts", () => {
    const text = readFileSync(path.resolve(import.meta.dirname, "..", "src", "runners", "exec.ts"), "utf8");
    expect(text).not.toMatch(/\bgitBinary\b/);
    expect(text).not.toMatch(/["'`]git(?:\.exe)?["'`]/);
  });
});
