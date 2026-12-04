import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("source scan of src/ward", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls git only through reviewGit/reviewGitBuffer with read subcommands", () => {
    const dir = path.resolve(import.meta.dirname, "..", "src", "ward");
    let files: string[];
    try {
      files = readdirSync(dir).filter((n) => n.endsWith(".ts"));
    } catch {
      files = [];
    }
    const allowed = new Set(["ls-tree", "ls-files", "cat-file", "rev-parse", "hash-object", "check-attr"]);
    for (const file of files) {
      const text = readFileSync(path.join(dir, file), "utf8");
      // Scanner runs go through the injected `exec` (runners/exec.ts); the
      // `spawnError` field of its result is allowed here.
      const withoutSpawnError = text.split("spawnError").join("");
      expect(
        withoutSpawnError,
        `${file} must not run git itself`,
      ).not.toMatch(/\brunGit\s*\(|execFile|\bspawn\s*\(|child_process/);
      const subcommands = [
        ...text.matchAll(/reviewGit(?:Buffer)?\(\s*[^,()]+,\s*\[\s*(?:\.\.\.[^,\]]+,\s*)*"([^"]+)"/g),
      ].map((m) => m[1]!);
      for (const s of subcommands) expect(allowed, `${file}: ${s}`).toContain(s);
      // No hash-object call may write: `-w` or `--stdin` never appears beside one.
      for (const m of text.matchAll(/"hash-object"([\s\S]{0,400})/g)) {
        const window = m[1]!;
        const nextCall = window.indexOf("reviewGit");
        const slice = nextCall === -1 ? window : window.slice(0, nextCall);
        expect(slice, `${file}: hash-object must not use -w`).not.toContain('"-w"');
        expect(slice, `${file}: hash-object must not use --stdin`).not.toContain('"--stdin"');
      }
    }
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
