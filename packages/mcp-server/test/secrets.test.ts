import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validateRepo } from "@hades/engine";
import { GitError } from "../../engine/src/errors.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createHadesServer } from "../src/server.js";
import { defineTool } from "../src/tool-kit.js";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";

setupCleanEnv();

// Lowercase so Windows path normalisation (which lowercases) cannot hide them
// from the case-sensitive redaction.
const TOKEN = "hades-token-marker-abc123";
const API_KEY = "hades-key-marker-xyz789";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
  delete process.env["GITHUB_TOKEN"];
  delete process.env["HADES_LLM_API_KEY"];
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

/** A real repo whose absolute path contains the token. */
function tokenRepo(): TestRepo {
  const r = makeRepo([
    {
      message: "init",
      files: {
        "package.json": '{"name":"x","scripts":{"test":"node check.mjs"}}\n',
        "check.mjs": "process.exit(0);\n",
        "src/a.js": "v0\n",
      },
    },
    { message: "fix one", files: { "src/a.js": "v1\n" } },
  ]);
  const moved = path.join(tmpdir(), `repo-${TOKEN}-${Date.now().toString(36)}`);
  renameSync(r.dir, moved);
  r.dir = moved;
  repos.push(r);
  return r;
}

/** A throwaway tool on its own server for white-box redaction checks. */
async function connectProbe(
  run: (sendProgress: (message: string) => Promise<void>) => Promise<string>,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const { server } = createHadesServer();
  defineTool(
    server,
    {
      name: "probe",
      description: "probe",
      input: z.strictObject({}),
      output: z.object({ ok: z.boolean() }),
      annotations: { readOnlyHint: true },
      run: async (_args, ctx) => {
        const out = await run((message) => ctx.sendProgress(message, 1));
        return { data: { ok: true }, summary: out };
      },
    },
    {},
  );
  const client = new Client({ name: "probe-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("secrets", () => {
  it("keeps a token out of a HadesConfigError result", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    const home = tempDir("hades-home-");
    const badRepo = path.join(tmpdir(), `no-such-${TOKEN}-repo`);
    // Non-vacuous: the engine error really contains the token.
    await expect(validateRepo(badRepo)).rejects.toThrow(TOKEN);

    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "summon", arguments: { repo: badRepo } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      await close();
    }
  });

  it("keeps the Enterprise token out of a HadesConfigError result", async () => {
    const enterprise = "hades-ghe-token-marker-q1w2e3";
    process.env["HADES_GITHUB_ENTERPRISE_TOKEN"] = enterprise;
    const home = tempDir("hades-home-");
    const badRepo = path.join(tmpdir(), `no-such-${enterprise}-repo`);
    await expect(validateRepo(badRepo)).rejects.toThrow(enterprise);
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "summon", arguments: { repo: badRepo } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(enterprise);
    } finally {
      await close();
      delete process.env["HADES_GITHUB_ENTERPRISE_TOKEN"];
    }
  });
  it("does not redact the API URL or the git path", async () => {
    process.env["HADES_GITHUB_API_URL"] = "https://ghe-marker.example/api/v3";
    process.env["HADES_GIT_PATH"] = "git-marker-path";
    const { client, close } = await connectProbe(async () => "url https://ghe-marker.example/api/v3 git git-marker-path");
    try {
      const result = await client.callTool({ name: "probe", arguments: {} });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toBe("url https://ghe-marker.example/api/v3 git git-marker-path");
    } finally {
      await close();
      delete process.env["HADES_GITHUB_API_URL"];
      delete process.env["HADES_GIT_PATH"];
    }
  });
  it("keeps the key out of a git error result", async () => {
    process.env["HADES_LLM_API_KEY"] = API_KEY;
    const { client, close } = await connectProbe(async () => {
      throw new GitError("git log -- boom", 128, `fatal: remote hung up on ${API_KEY}`);
    });
    try {
      const result = await client.callTool({ name: "probe", arguments: {} });
      expect(result.isError).toBe(true);
      const blob = JSON.stringify(result);
      expect(blob).not.toContain(API_KEY);
      expect(blob).toContain("***");
    } finally {
      await close();
      delete process.env["HADES_LLM_API_KEY"];
    }
  });

  it("keeps secrets out of progress notifications", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    process.env["HADES_LLM_API_KEY"] = API_KEY;
    const seen: string[] = [];
    const { client, close } = await connectProbe(async (sendProgress) => {
      await sendProgress(`working on ${TOKEN} with ${API_KEY}`);
      return "done";
    });
    try {
      const result = await client.callTool(
        { name: "probe", arguments: {} },
        undefined,
        { onprogress: (p: { message?: unknown }) => {
          if (typeof p.message === "string") seen.push(p.message);
        } },
      );
      expect(result.isError).toBeFalsy();
      expect(seen.length).toBeGreaterThan(0);
      for (const message of seen) {
        expect(message).not.toContain(TOKEN);
        expect(message).not.toContain(API_KEY);
      }
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain(API_KEY);
    } finally {
      await close();
    }
  });

  it("keeps secrets out of tool results for a repo path holding them", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    process.env["HADES_LLM_API_KEY"] = API_KEY;
    const r = tokenRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({ name: "summon", arguments: { repo: r.dir } });
      expect(result.isError).toBeFalsy();
      const blob = JSON.stringify(result);
      expect(blob).not.toContain(TOKEN);
      expect(blob).not.toContain(API_KEY);
    } finally {
      await close();
    }
  });

  it("keeps secrets out of the cancel log line", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    const r = tokenRepo();
    const home = tempDir("hades-home-");
    // Slow the tool run so the abort lands mid-run.
    writeFileSync(
      path.join(r.dir, "check.mjs"),
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);\n",
    );
    execFileSync("git", ["add", "-A"], { cwd: r.dir });
    execFileSync("git", ["commit", "-q", "-m", "slow the check"], { cwd: r.dir });
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true as never);
    const { client, slot, close } = await connect({ hadesHome: home });
    try {
      const controller = new AbortController();
      const pending = client.callTool(
        { name: "resurrect", arguments: { repo: r.dir, shas: [r.shas[1]!] } },
        undefined,
        { signal: controller.signal },
      );
      pending.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      controller.abort();
      await expect(pending).rejects.toThrow();
      // The cancel line is logged before the slot releases, so wait for that.
      const settled = Date.now() + 60_000;
      while (slot.current !== undefined) {
        if (Date.now() > settled) throw new Error("slot did not free after abort");
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const logged = errSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain("resurrect cancelled for");
      expect(logged).not.toContain(TOKEN);
    } finally {
      errSpy.mockRestore();
      await close();
    }
  });

  it("never sends secrets to the git child environment", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    process.env["HADES_LLM_API_KEY"] = API_KEY;
    const { gitEnvironment } = await import("../../engine/src/git/exec.js");
    const childEnv = gitEnvironment();
    expect(Object.values(childEnv).join("\n")).not.toContain(TOKEN);
    expect(Object.values(childEnv).join("\n")).not.toContain(API_KEY);
  });

  it("keeps a token out of Judgment errors, results and progress messages", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    process.env["HADES_LLM_API_KEY"] = API_KEY;
    const home = tempDir("hades-home-");
    const badRepo = path.join(tmpdir(), `no-such-${TOKEN}-repo`);
    // Non-vacuous: the engine error really contains the token.
    await expect(validateRepo(badRepo)).rejects.toThrow(TOKEN);
    const { client, close } = await connect({ hadesHome: home, host: null, llm: null });
    try {
      const judged = await client.callTool({ name: "judge", arguments: { repo: badRepo, target: { kind: "uncommitted" } } });
      expect(judged.isError).toBe(true);
      const reported = await client.callTool({ name: "judgment_report", arguments: { repo: badRepo } });
      expect(reported.isError).toBe(true);
      for (const result of [judged, reported]) {
        expect(JSON.stringify(result)).not.toContain(TOKEN);
        expect(JSON.stringify(result)).toContain("***");
      }
      // A real Judgment of a Repo whose path holds the token: nothing the Server sends holds it.
      const r = tokenRepo();
      writeFileSync(path.join(r.dir, "src", "a.js"), "v2\n");
      const messages: string[] = [];
      const page = await client.callTool(
        { name: "judge", arguments: { repo: r.dir, target: { kind: "uncommitted" } } },
        undefined,
        { onprogress: (p: { message?: unknown }) => {
          if (typeof p.message === "string") messages.push(p.message);
        } },
      );
      expect(page.isError).toBeFalsy();
      expect(messages.length).toBeGreaterThan(0);
      const { judgmentId } = page.structuredContent as { judgmentId: string };
      const submitted = await client.callTool({
        name: "submit_omens",
        arguments: { judgmentId, omens: [{ file: "src/a.js", lines: [1, 1], severity: "nitpick", title: `t ${API_KEY}`, explanation: `e ${TOKEN}` }] },
      });
      const report = await client.callTool({ name: "judgment_report", arguments: { repo: r.dir } });
      const blob = JSON.stringify([page, submitted, report, messages]);
      expect(blob).not.toContain(TOKEN);
      expect(blob).not.toContain(API_KEY);
    } finally {
      await close();
    }
  });
});