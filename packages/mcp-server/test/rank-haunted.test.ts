import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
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

describe("rank_haunted", () => {
  it("ranks fixed files first", async () => {
    const repo = makeRepo([
      { message: "fix crash in a", files: { "src/a.ts": "export const a = 1;\n" } },
      { message: "fix a again", files: { "src/a.ts": "export const a = 2;\n" } },
    ]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "rank_haunted", arguments: { repo: repo.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        headSha: string;
        files: Array<{ path: string; fixes: number }>;
      };
      expect(data.headSha).toBe(repo.shas[repo.shas.length - 1]);
      expect(data.files[0]!.path).toBe("src/a.ts");
      expect(data.files[0]!.fixes).toBe(2);
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toContain("src/a.ts");
    } finally {
      await close();
    }
  });

  it("reports an empty repo with a warning", async () => {
    const repo = makeRepo([]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "rank_haunted", arguments: { repo: repo.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as { headSha: null; files: unknown[] };
      expect(data.headSha).toBeNull();
      expect(data.files).toEqual([]);
    } finally {
      await close();
    }
  });

  it("rejects invalid input", async () => {
    const repo = makeRepo([{ message: "init", files: { "src/a.ts": "x\n" } }]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      expect((await client.callTool({ name: "rank_haunted", arguments: {} })).isError).toBe(true);
      expect(
        (await client.callTool({ name: "rank_haunted", arguments: { repo: 42 } })).isError,
      ).toBe(true);
      expect(
        (await client.callTool({ name: "rank_haunted", arguments: { repo: repo.dir, extra: 1 } }))
          .isError,
      ).toBe(true);
    } finally {
      await close();
    }
  });
});
