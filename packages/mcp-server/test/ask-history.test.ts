import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askHistory as engineAskHistory } from "@hades/engine";
import { createFakeLlm } from "../../engine/test/helpers/fake-llm.js";

vi.mock("@hades/engine", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@hades/engine")>();
  return { ...mod, askHistory: vi.fn(mod.askHistory) };
});

function engineAskHistoryCalls(): unknown[][] {
  return (engineAskHistory as unknown as { mock: { calls: unknown[][] } }).mock.calls;
}
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { UNTRUSTED_LABEL } from "../src/summary/untrusted.js";
import { jsonBytes } from "../src/budget.js";
import { RESULT_MAX_BYTES } from "../src/budget.js";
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

function fixtureRepo() {
  const repo = makeRepo([
    { message: "init", files: { "src/a.ts": "export const a = 1;\n" } },
    { message: "fix crash in a", files: { "src/a.ts": "export const a = 2;\n" } },
  ]);
  repos.push(repo);
  return repo;
}

function marker(): string {
  return `HADES-SECRET-${randomBytes(8).toString("hex")}`;
}

describe("ask_history", () => {
  it("answers for a file with the untrusted label", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts" },
      });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        commits: Array<{ sha: string; diff: string }>;
        echoes: Array<{ sha: string; confidence: string }>;
        host: { mode: string };
      };
      expect(data.commits.length).toBeGreaterThan(0);
      expect(data.echoes.length).toBe(data.commits.length);
      expect(data.host.mode).toBe("local");
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toContain(UNTRUSTED_LABEL);
    } finally {
      await close();
    }
  });

  it("answers for lines and for a symbol", async () => {
    const repo = makeRepo([
      { message: "init", files: { "src/a.ts": "export function hello() {\n  return 1;\n}\n" } },
      { message: "fix hello", files: { "src/a.ts": "export function hello() {\n  return 2;\n}\n" } },
    ]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const lines = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts", lines: [1, 2] },
      });
      expect(lines.isError).toBeFalsy();
      const symbol = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts", symbol: "hello" },
      });
      expect(symbol.isError).toBeFalsy();
      const data = symbol.structuredContent as { commits: unknown[] };
      expect(data.commits.length).toBeGreaterThan(0);
    } finally {
      await close();
    }
  });

  it.each([
    ["absolute POSIX", "/etc/passwd"],
    ["drive-letter", "C:\\Windows\\x"],
    ["UNC", "\\\\server\\share"],
    ["parent escape", "../x"],
    ["nested escape", "a/../../b"],
    ["secret .env", ".env"],
    ["secret nested .env", "src/.env.local"],
    ["secret pem", "server.pem"],
    ["secret key", "id_rsa"],
    ["secret p12", "bundle.p12"],
  ])("rejects %s without calling the engine", async (_label, file) => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      // A valid repo: only the schema can produce this error, so the engine ran no git call.
      const result = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).toMatch(/Invalid file|Hades does not read secret files/);
    } finally {
      await close();
    }
  });

  it("shows secret file omitted across a rename from .env", async () => {
    const secret = marker();
    const repo = makeRepo([
      { message: "init", files: { ".env": `SECRET=${secret}\n`, "other.txt": "x\n" } },
      {
        message: "fix config loading",
        files: { ".env": null, "config.ts": `SECRET=${secret}\nPORT=1\n` },
      },
    ]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "config.ts" },
      });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as { commits: Array<{ diff: string }> };
      const text = JSON.stringify(data);
      expect(text).toContain("secret file omitted");
      expect(text).not.toContain(secret);
    } finally {
      await close();
    }
  });

  it("never puts Secret-file content in echo prompts", async () => {
    const secret = marker();
    const repo = makeRepo([
      { message: "init", files: { ".env": `SECRET=${secret}\n`, "other.txt": "x\n" } },
      {
        message: "fix config loading",
        files: { ".env": null, "config.ts": `SECRET=${secret}\nPORT=1\n` },
      },
    ]);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const fake = createFakeLlm([
      // Not a string at runtime either: the reply is a function, as before. Only the type is cast.
      (() => JSON.stringify({ explanation: "the config probably loaded from this change" })) as unknown as string,
    ]);
    const { client, close } = await connect({ hadesHome: home, llm: fake });
    try {
      const result = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "config.ts" },
      });
      expect(result.isError).toBeFalsy();
      expect(fake.calls.length).toBeGreaterThan(0);
      for (const call of fake.calls) {
        expect(call.user).not.toContain(secret);
        expect(call.system).not.toContain(secret);
      }
    } finally {
      await close();
    }
  });

  it("keeps 30 diffs and marks 10 summaryOnly on a 40-commit fixture", async () => {
    const commits = Array.from({ length: 40 }, (_, i) => ({
      message: `fix ${i}`,
      files: { "src/a.ts": `export const a = ${i};\n` },
    }));
    const repo = makeRepo(commits);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts" },
      });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        commits: Array<{ diff: string; summaryOnly?: boolean }>;
        echoes: unknown[];
        truncated?: { commits: number; note: string };
      };
      expect(data.commits.length).toBe(40);
      expect(data.commits.filter((c) => !c.summaryOnly).length).toBe(30);
      expect(data.commits.filter((c) => c.summaryOnly === true).length).toBe(10);
      expect(data.echoes.length).toBe(40);
      expect(data.truncated).toBeUndefined();
      for (const commit of data.commits) {
        expect(commit.diff.length).toBeLessThanOrEqual(2048 + 50);
      }
    } finally {
      await close();
    }
  });

  it("stays under 60 KB on an over-60 KB fixture, with N in the note", async () => {
    const commits = Array.from({ length: 40 }, (_, i) => ({
      message: `fix ${i} with a long subject line to add weight`,
      files: { "src/a.ts": `${"y".repeat(5000)}\n// ${i}\n` },
    }));
    const repo = makeRepo(commits);
    repos.push(repo);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const result = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts" },
      });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as {
        commits: Array<{ diff: string }>;
        truncated?: { commits: number; note: string };
        warnings: string[];
      };
      expect(jsonBytes(result.structuredContent)).toBeLessThanOrEqual(RESULT_MAX_BYTES);
      expect(data.truncated).toBeDefined();
      expect(data.truncated!.note).toBe(`truncated, ${data.truncated!.commits} more`);
      expect(data.warnings.some((w) => w.includes(`truncated, ${data.truncated!.commits} more`))).toBe(
        true,
      );
      for (const commit of data.commits) {
        expect(commit.diff.length).toBeLessThanOrEqual(2048 + 50);
      }
    } finally {
      await close();
    }
  });

  it("works with No LLM and a null host", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    // setupCleanEnv removed HADES_LLM_* and GITHUB_TOKEN; no llm injected.
    const { client, close } = await connect({ hadesHome: home, host: null });
    try {
      const result = await client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts" },
      });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as { host: { mode: string } };
      expect(data.host.mode).toBe("local");
    } finally {
      await close();
    }
  });

  it("passes an injected host through and omits it by default", async () => {
    const repo = fixtureRepo();
    const home = tempDir("hades-home-");
    engineAskHistoryCalls().length = 0;
    const nulled = await connect({ hadesHome: home, host: null });
    try {
      const result = await nulled.client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts" },
      });
      expect(result.isError).toBeFalsy();
      const calls = engineAskHistoryCalls();
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[calls.length - 1]![3]).toMatchObject({ host: null });
    } finally {
      await nulled.close();
    }

    // Default path: no host key at all, so the engine default applies
    // (real host client for GitHub remotes, token from the environment).
    engineAskHistoryCalls().length = 0;
    const plain = await connect({ hadesHome: home });
    try {
      const result = await plain.client.callTool({
        name: "ask_history",
        arguments: { repo: repo.dir, file: "src/a.ts" },
      });
      expect(result.isError).toBeFalsy();
      const calls = engineAskHistoryCalls();
      expect(calls.length).toBeGreaterThan(0);
      const deps = calls[calls.length - 1]![3] as Record<string, unknown>;
      expect("host" in deps).toBe(false);
    } finally {
      await plain.close();
    }
  });
});
