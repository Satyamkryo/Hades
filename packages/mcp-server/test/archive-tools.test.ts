import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("archive tools", () => {
  it("previews, writes with its previewId, then removes on a fixture repo", async () => {
    const r = makeRepo([
      { message: "add app", files: { "src/app.js": "const a = 1;\n" } },
      { message: "fix crash when a is null", files: { "src/app.js": "const a = 2;\n" } },
    ]);
    repos.push(r);
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const { client, close } = await connect({ hadesHome, host: null, llm: null, env: {} });
    try {
      const preview = await client.callTool({ name: "archive_preview", arguments: { repo: r.dir } });
      expect(preview.isError).toBeFalsy();
      const data = preview.structuredContent as {
        empty: boolean; previewId: string; files: { path: string; action: string; content: string }[];
      };
      expect(data.empty).toBe(false);
      expect(data.previewId).toMatch(/^p-[0-9a-f]{32}$/);
      expect(data.files.map((f) => f.path)).toEqual([".kiro/steering/hades-archive.md"]);
      const text = (preview.content as { text: string }[])[0]!.text;
      expect(text).toContain("Write these files to the repo?");
      expect(text).not.toContain("confirm: true");

      const written = await client.callTool({
        name: "archive_write",
        arguments: { repo: r.dir, previewId: data.previewId, confirm: true },
      });
      expect(written.isError).toBeFalsy();
      expect((written.structuredContent as { written: string[] }).written).toEqual([
        ".kiro/steering/hades-archive.md",
      ]);
      expect(existsSync(path.join(r.dir, ".kiro", "steering", "hades-archive.md"))).toBe(true);
      const disk = await readFile(path.join(r.dir, ".kiro", "steering", "hades-archive.md"), "utf8");
      expect(disk).toBe(data.files[0]!.content);

      const removed = await client.callTool({ name: "archive_remove", arguments: { repo: r.dir, confirm: true } });
      expect(removed.isError).toBeFalsy();
      expect((removed.structuredContent as { removed: string[] }).removed).toEqual([
        ".kiro/steering/hades-archive.md",
      ]);
      expect(existsSync(path.join(r.dir, ".kiro"))).toBe(false);
    } finally {
      await close();
    }
  });
});
