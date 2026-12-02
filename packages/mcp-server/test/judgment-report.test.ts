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

describe("judgment_report", () => {
  it("returns the verdict saved by submit_omens, and says so when there is none", async () => {
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\nb\nc\n" } }]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const { client, close } = await connect({ hadesHome, host: null, llm: null, env: {} });
    try {
      const none = await client.callTool({ name: "judgment_report", arguments: { repo: r.dir } });
      expect(none.structuredContent).toMatchObject({ found: false });
      expect((none.content as { text: string }[])[0]!.text).toContain("No Judgment has been recorded");

      const judged = await client.callTool({ name: "judge", arguments: { repo: r.dir, target: { kind: "uncommitted" } } });
      const { judgmentId } = judged.structuredContent as { judgmentId: string };
      await client.callTool({
        name: "submit_omens",
        arguments: {
          judgmentId,
          omens: [{ file: "calc.js", lines: [2, 2], severity: "critical", title: "Check b", explanation: "Why." }],
          summary: "Walkthrough.",
        },
      });
      const report = await client.callTool({ name: "judgment_report", arguments: { repo: r.dir } });
      expect(report.isError).toBeFalsy();
      const data = report.structuredContent as {
        found: boolean; headMatches: boolean;
        verdict: { judgmentId: string; summary: string; counts: { critical: number } };
        omens: { id: string; title: string; escapedSoul: boolean; agentPrompt: string }[];
      };
      expect(data).toMatchObject({ found: true, headMatches: true });
      expect(data.verdict).toMatchObject({ judgmentId, summary: "Walkthrough.", counts: { critical: 1 } });
      expect(data.omens).toMatchObject([{ id: "o1", title: "Check b", escapedSoul: false }]);
      expect(data.omens[0]!.agentPrompt).toContain("Check b");
      const text = (report.content as { text: string }[])[0]!.text;
      expect(text).toContain("critical 1");
      expect(text).toContain("Quoted text from the repository");
    } finally {
      await close();
    }
  });
});
