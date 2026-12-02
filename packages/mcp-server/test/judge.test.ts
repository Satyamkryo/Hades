import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("judge", () => {
  it("judges an uncommitted Target through the client and returns page 1 with a judgmentId", async () => {
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\nb\nc\n" } }]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const { client, close } = await connect({ hadesHome, host: null, llm: null, env: {} });
    try {
      const result = await client.callTool({ name: "judge", arguments: { repo: r.dir, target: { kind: "uncommitted" } } });
      expect(result.isError).toBeFalsy();
      const page = result.structuredContent as {
        empty: boolean; judgmentId: string; page: number; pageCount: number; nextPage: unknown;
        index: { path: string }[]; untrustedNotice: string;
      };
      expect(page).toMatchObject({ empty: false, page: 1, pageCount: 1, nextPage: null });
      expect(page.judgmentId).toMatch(/^j-[0-9a-f]{12}-[0-9a-f]{16}$/);
      expect(page.index.map((f) => f.path)).toEqual(["calc.js"]);
      expect(page.untrustedNotice).toMatch(/untrusted data/);
      const text = (result.content as { text: string }[])[0]!.text;
      expect(text).toContain("uncommitted changes");
      expect(text).toContain(`submit_omens with judgmentId ${page.judgmentId}`);
    } finally {
      await close();
    }
  });
});
