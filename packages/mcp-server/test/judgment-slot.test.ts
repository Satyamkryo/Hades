import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { git, makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { createFakeHost } from "../../engine/test/helpers/fake-host.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

const repos: TestRepo[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("Judgment slot", () => {
  it("refuses a second new Judgment for the same Repo while the first runs, then frees the slot", async () => {
    const r = makeRepo([
      { message: "add calc", files: { "calc.js": "a\nb\nc\n" } },
      { message: "touch calc", files: { "calc.js": "a\nb2\nc\n" } },
    ]);
    repos.push(r);
    git(r.dir, "remote", "add", "origin", "https://github.com/octo/lib.git");
    writeFileSync(path.join(r.dir, "calc.js"), "a\nb changed\nc\n");
    const hadesHome = mkdtempSync(path.join(tmpdir(), "hades-home-"));
    homes.push(hadesHome);

    // The first Judgment stops in the host's history read until the test lets it go.
    let reached!: () => void;
    const inHistory = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = createFakeHost();
    const host = {
      ...fake.host,
      commitPulls: async (sha: string) => {
        reached();
        await gate;
        return fake.host.commitPulls(sha);
      },
    };
    const { client, close } = await connect({ hadesHome, host, llm: null, env: {} });
    try {
      const args = { repo: r.dir, target: { kind: "uncommitted" } };
      const first = client.callTool({ name: "judge", arguments: args });
      await inHistory;
      const second = await client.callTool({ name: "judge", arguments: args });
      expect(second.isError).toBe(true);
      expect((second.content as { text: string }[])[0]!.text).toContain("A Judgment is already being prepared");
      release();
      expect((await first).isError).toBeFalsy(); // the running Judgment was not affected
      const third = await client.callTool({ name: "judge", arguments: args });
      expect(third.isError).toBeFalsy(); // the slot was released
    } finally {
      release();
      await close();
    }
  });
});
