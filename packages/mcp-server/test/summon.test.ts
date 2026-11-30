import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { UNTRUSTED_LABEL } from "../src/summary/untrusted.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), name));
  tempDirs.push(dir);
  return dir;
}

const repos: TestRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

function smallRepo() {
  const repo = makeRepo([
    { message: "init", files: { "src/a.ts": "export const a = 1;\n" } },
    { message: "fix crash in a", files: { "src/a.ts": "export const a = 2;\n" } },
  ]);
  repos.push(repo);
  return repo;
}

function fixRepo() {
  // Message mode needs more than 50 scanned commits with at least 3 rule matches.
  // The scan drops the root commit, so build 53 (52 scanned).
  const commits = Array.from({ length: 50 }, (_, i) => ({
    message: `update stuff ${i}`,
    files: { "src/a.ts": `export const a = ${i};\n` },
  }));
  commits.push(
    { message: "fix crash one", files: { "src/a.ts": "export const a = 100;\n" } },
    { message: "fix crash two", files: { "src/a.ts": "export const a = 101;\n" } },
    { message: "fix crash three", files: { "src/a.ts": "export const a = 102;\n" } },
  );
  const repo = makeRepo(commits);
  repos.push(repo);
  return repo;
}

describe("summon", () => {
  it("lists fixes with files, untrusted label and No LLM", async () => {
    const repo = fixRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "summon", arguments: { repo: repo.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        mode: string;
        candidates: Array<{ sha: string; files: string[]; wouldRevert: string[] }>;
      };
      expect(data.mode).toBe("message");
      expect(data.candidates.length).toBeGreaterThan(0);
      expect(data.candidates[0]!.wouldRevert).toContain("src/a.ts");
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toContain(UNTRUSTED_LABEL);
    } finally {
      await close();
    }
  });

  it("marks fixes with nothing to revert in the data and the summary", async () => {
    const repo = makeRepo([
      { message: "init", files: { "src/a.ts": "export const a = 1;\n", "README.md": "# a\n" } },
      { message: "fix crash in a", files: { "src/a.ts": "export const a = 2;\n" } },
      { message: "fix the docs typo", files: { "README.md": "# a fixed\n" } },
    ]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "summon", arguments: { repo: repo.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        candidates: Array<{ message: string; nothingToRevert: boolean; wouldRevert: string[] }>;
      };
      const byMessage = new Map(data.candidates.map((c) => [c.message, c]));
      expect(byMessage.get("fix crash in a")).toMatchObject({ nothingToRevert: false, wouldRevert: ["src/a.ts"] });
      expect(byMessage.get("fix the docs typo")).toMatchObject({ nothingToRevert: true, wouldRevert: [] });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toContain("[nothing to revert]");
      expect(text).toContain("[revert: src/a.ts]");
      expect(text).not.toContain("[revert: none]");
    } finally {
      await close();
    }
  });
  it("returns an empty list for an empty repo", async () => {
    const repo = makeRepo([]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "summon", arguments: { repo: repo.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as { headSha: null; candidates: unknown[] };
      expect(data.headSha).toBeNull();
      expect(data.candidates).toEqual([]);
    } finally {
      await close();
    }
  });

  it("explains diff-review mode", async () => {
    const repo = makeRepo([
      { message: "init", files: { "src/a.ts": "export const a = 1;\n" } },
      { message: "refactor stuff", files: { "src/a.ts": "export const a = 2;\n" } },
    ]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "summon", arguments: { repo: repo.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as { mode: string; note?: string };
      expect(data.mode).toBe("diff-review");
      expect(data.note).toMatch(/judge which are bug fixes/);
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toMatch(/judge which are bug fixes/);
    } finally {
      await close();
    }
  });

  it("rejects missing, mistyped and unknown fields without calling the engine", async () => {
    const repo = smallRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const missing = await client.callTool({ name: "summon", arguments: {} });
      expect(missing.isError).toBe(true);
      const wrongType = await client.callTool({ name: "summon", arguments: { repo: 42 } });
      expect(wrongType.isError).toBe(true);
      // Valid repo plus an unknown field: success would prove the engine ran.
      const unknown = await client.callTool({
        name: "summon",
        arguments: { repo: repo.dir, extra: 1 },
      });
      expect(unknown.isError).toBe(true);
    } finally {
      await close();
    }
  });
});
