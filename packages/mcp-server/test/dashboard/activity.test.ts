import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeRepo, type TestRepo } from "../../../engine/test/helpers/repo.js";
import { ActivityLog } from "../../src/dashboard/activity/log.js";
import { connect } from "../helpers/client.js";
import { setupCleanEnv } from "../helpers/env.js";

setupCleanEnv();

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("dashboard activity", () => {
  it("a judge call writes tool-start, a history phase, a peek and tool-end to the session file in order", async () => {
    const r = makeRepo([{ message: "add calc", files: { "calc.js": "a\nb\nc\n" } }]);
    repos.push(r);
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);
    const activity = await ActivityLog.create({ hadesHome, env: {} });
    const { client, close } = await connect({ hadesHome, host: null, llm: null, env: {}, activity });
    try {
      const result = await client.callTool({
        name: "judge",
        arguments: { repo: r.dir, target: { kind: "uncommitted" } },
      });
      expect(result.isError).toBeFalsy();
      await activity.flush();
      const dir = path.join(hadesHome, "activity");
      const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
      expect(files).toHaveLength(1);
      const lines = readFileSync(path.join(dir, files[0]!), "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { kind: string; tool?: string; step?: string; what?: string });
      const kinds: string[] = [];
      for (const line of lines) {
        if (line.kind === "tool-start" && line.tool === "judge") kinds.push("tool-start");
        else if (line.kind === "phase" && line.step === "history") kinds.push("phase:history");
        else if (line.kind === "peek") kinds.push("peek");
        else if (line.kind === "tool-end") kinds.push("tool-end");
      }
      expect(kinds).toEqual(["tool-start", "phase:history", "peek", "tool-end"]);
      const start = lines.find((l) => l.kind === "tool-start") as unknown as {
        tool: string;
        repo: { id: string; name: string };
        inputs: Record<string, unknown>;
      };
      expect(start.tool).toBe("judge");
      expect(start.repo.id).toMatch(/^[0-9a-f]{16}$/);
      expect(start.inputs["target"]).toBe("uncommitted");
      const phase = lines.find((l) => l.kind === "phase" && l.step === "history") as unknown as {
        fields: Record<string, unknown>;
      };
      expect(phase.fields["file"]).toBe("calc.js");
      const peek = lines.find((l) => l.kind === "peek") as unknown as { what: string };
      expect(peek.what).toBe("calc.js");
      const end = lines.find((l) => l.kind === "tool-end") as unknown as {
        outcome: string;
        counts: Record<string, number>;
      };
      expect(end.outcome).toBe("ok");
      expect(typeof end.counts["files"]).toBe("number");
    } finally {
      await close();
    }
  });
});
