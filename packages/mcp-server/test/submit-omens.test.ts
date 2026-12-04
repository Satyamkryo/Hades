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

describe("submit_omens", () => {
  it("accepts valid Omens, rejects a bad one, and saves the verdict", async () => {
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\nb\nc\n" } }]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const { client, close } = await connect({ hadesHome, host: null, llm: null, env: {} });
    try {
      const judged = await client.callTool({ name: "judge", arguments: { repo: r.dir, target: { kind: "uncommitted" } } });
      const { judgmentId } = judged.structuredContent as { judgmentId: string };
      const result = await client.callTool({
        name: "submit_omens",
        arguments: {
          judgmentId,
          omens: [
            { file: "calc.js", lines: [2, 2], severity: "warning", title: "Check b", explanation: "Why.", quote: "b changed" },
            "not an omen",
            { file: "calc.js", lines: [2, 2], severity: "loud", title: "Bad", explanation: "Why.", extra: 1 },
          ],
          summary: "Walkthrough.",
        },
      });
      expect(result.isError).toBeFalsy(); // a bad Omen is a rejection, never a tool error
      const data = result.structuredContent as {
        accepted: { index: number; id: string; agentPrompt?: string; escapedSoul: boolean }[];
        rejected: { index: number; code: string }[];
        counts: { warning: number };
        summaryStored: boolean;
        verdictPath: string | null;
      };
      expect(data.accepted).toMatchObject([{ index: 0, id: "o1", escapedSoul: false }]);
      expect(data.accepted[0]!.agentPrompt).toContain("Check b");
      expect(data.accepted[0]!.agentPrompt).toMatch(/^Omens are Hades's review findings\./);
      expect(data.rejected.map((x) => [x.index, x.code])).toEqual([[1, "invalid-field"], [2, "invalid-field"]]);
      expect(data.counts.warning).toBe(1);
      expect(data.summaryStored).toBe(true);
      expect(data.verdictPath).not.toBeNull();
      const text = (result.content as { text: string }[])[0]!.text;
      expect(text).toContain("1 accepted, 2 rejected");
      expect(text).toContain("call submit_omens again with the same judgmentId");
      expect(text).toContain("Hades verdict: what to do next.");
      expect(text).toContain("Done means no critical Omens left.");
    } finally {
      await close();
    }
  });
});
