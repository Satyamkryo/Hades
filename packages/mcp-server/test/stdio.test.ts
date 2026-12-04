import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { setupCleanEnv } from "./helpers/env.js";
import { awaitNoNewLeftovers } from "./helpers/leftovers.js";

setupCleanEnv();

const here = path.dirname(fileURLToPath(import.meta.url));
const distIndex = path.resolve(here, "..", "dist", "index.js");
const hasDist = existsSync(distIndex);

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

function worktrees(repoDir: string): string[] {
  return execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoDir,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  })
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
}

interface Session {
  child: ChildProcess;
  stderr: string[];
  lines: () => string[];
  send: (message: unknown) => void;
  nextResult: (id: number | string) => Promise<unknown>;
  waitExit: (ms: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  kill: () => void;
}

async function startServer(home: string): Promise<Session> {
  const child: ChildProcess = spawn(process.execPath, [distIndex], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      // The spawned server must never open a real browser window in tests.
      HADES_DASHBOARD: "off",
      HADES_LLM_BASE_URL: "",
      HADES_LLM_API_KEY: "",
      HADES_LLM_MODEL: "",
      GITHUB_TOKEN: "",
    },
    windowsHide: true,
  });
  const stderr: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr.push(chunk.toString());
  });
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  const session: Session = {
    child,
    stderr,
    lines: () => stdout.split("\n").filter((line) => line.trim() !== ""),
    send: (message: unknown) => {
      child.stdin?.write(`${JSON.stringify(message)}\n`);
    },
    nextResult: async (id: number | string) => {
      const deadline = Date.now() + 60_000;
      for (;;) {
        for (const line of stdout.split("\n")) {
          if (line.trim() === "") continue;
          let parsed: { id?: unknown; result?: unknown; error?: unknown };
          try {
            parsed = JSON.parse(line) as typeof parsed;
          } catch {
            continue;
          }
          if (parsed.id === id) {
            if (parsed.error !== undefined) {
              throw new Error(`server error: ${JSON.stringify(parsed.error)}`);
            }
            return parsed.result;
          }
        }
        if (Date.now() > deadline) {
          throw new Error(`no result for request ${String(id)}; stderr: ${stderr.join("")}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    waitExit: (ms: number) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const done = (code: number | null, signal: NodeJS.Signals | null): void => resolve({ code, signal });
        child.on("close", done);
        setTimeout(() => {
          child.off("close", done);
          reject(new Error(`server did not exit; stderr: ${stderr.join("")}`));
        }, ms);
      }),
    kill: () => {
      try {
        if (process.platform === "win32" && child.pid !== undefined) {
          // Kill the server and anything it started (test runners).
          execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // Already exited.
      }
    },
  };
  // A failed or timed-out handshake must not leave an orphan server behind.
  try {
    session.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "stdio-test", version: "0.0.0" },
      },
    });
    await session.nextResult(1);
    session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  } catch (error) {
    session.kill();
    throw error;
  }
  return session;
}

function smallRepo(): TestRepo {
  const r = makeRepo([
    {
      message: "init",
      files: {
        "package.json": '{"name":"x","scripts":{"test":"node check.mjs"}}\n',
        "check.mjs": "process.exit(0);\n",
        "src/a.js": "v0\n",
      },
    },
    { message: "fix quick", files: { "src/a.js": "v1\n" } },
  ]);
  repos.push(r);
  return r;
}

describe.skipIf(!hasDist)("stdio entry point", () => {
  it("lists tools with the right annotations, serves hades_guide and runs a small resurrect over clean JSON-RPC", async () => {
    if (!hasDist) {
      console.log("skipped: dist/index.js is missing (run npm run build first)");
      return;
    }
    const home = tempDir("hades-stdio-home-");
    const r = smallRepo();
    const session = await startServer(home);
    try {
      session.send({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} });
      const listed = (await session.nextResult(10)) as {
        tools: Array<{ name: string; annotations?: Record<string, unknown> }>;
      };
      const byName = new Map(listed.tools.map((tool) => [tool.name, tool.annotations ?? {}]));
      expect([...byName.keys()].sort()).toEqual(
        ["archive_preview", "archive_remove", "archive_write", "ask_history", "cerberus_post", "cerberus_preview", "hades_dashboard", "hades_guide", "judge", "judgment_report", "rank_haunted", "resurrect", "resurrection_report", "submit_omens", "summon", "ward", "ward_report"].sort(),
      );
      expect(byName.get("summon")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("resurrect")).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      });
      expect(byName.get("resurrection_report")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("ask_history")).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      expect(byName.get("rank_haunted")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("hades_guide")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("hades_dashboard")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("judge")).toMatchObject({ readOnlyHint: true, openWorldHint: true });
      expect(byName.get("submit_omens")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("judgment_report")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("ward")).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
      expect(byName.get("ward_report")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(byName.get("archive_preview")).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
      expect(byName.get("archive_write")).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
      expect(byName.get("archive_remove")).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
      expect(byName.get("cerberus_preview")).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
      expect(byName.get("cerberus_post")).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });

      session.send({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "hades_guide", arguments: { name: "judgment" } },
      });
      const guided = (await session.nextResult(11)) as {
        structuredContent: { name: string; available: boolean; known: string[] };
      };
      expect(guided.structuredContent.name).toBe("judgment");
      expect(guided.structuredContent.known).toContain("summon-and-guard");

      session.send({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "resurrect", arguments: { repo: r.dir, shas: [r.shas[1]!] } },
      });
      const resurrected = (await session.nextResult(12)) as {
        isError?: boolean;
        structuredContent: { status: string; entries: unknown[]; reportPath: string | null };
      };
      expect(resurrected.isError).toBeFalsy();
      expect(resurrected.structuredContent.status).toBe("ok");
      expect(resurrected.structuredContent.entries).toHaveLength(1);

      session.child.stdin?.end();
      const { code } = await session.waitExit(30_000);
      expect(code).toBe(0);

      // Every stdout line is a complete JSON-RPC message; only logs go to stderr.
      for (const line of session.lines()) {
        const parsed = JSON.parse(line) as { jsonrpc?: unknown };
        expect(parsed.jsonrpc).toBe("2.0");
      }
      expect(session.lines().length).toBeGreaterThan(0);
      expect(worktrees(r.dir)).toHaveLength(1);
    } finally {
      session.kill();
    }
  }, 180_000);

  it("closing the transport during a run leaves no worktree", async () => {
    if (!hasDist) {
      console.log("skipped: dist/index.js is missing (run npm run build first)");
      return;
    }
    const r = makeRepo([
      {
        message: "init",
        files: {
          "package.json": '{"name":"x","scripts":{"test":"node check.mjs"}}\n',
          "check.mjs": "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);\n",
          "src/a.js": "v0\n",
        },
      },
      { message: "fix slow", files: { "src/a.js": "v1\n" } },
    ]);
    repos.push(r);
    const home = tempDir("hades-stdio-home-");
    const tmpBefore = readdirSync(os.tmpdir()).filter((name) => name.startsWith("hades-summon-")).sort();
    const session = await startServer(home);
    try {
      session.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "resurrect", arguments: { repo: r.dir, shas: [r.shas[1]!] } },
      });

      // Wait until the run created its worktree, then close stdin.
      const spinUp = Date.now() + 30_000;
      while (worktrees(r.dir).length < 2) {
        if (Date.now() > spinUp) throw new Error(`run never started; stderr: ${session.stderr.join("")}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      session.child.stdin?.end();
      const { code } = await session.waitExit(60_000);
      expect(code).toBe(0);

      const settled = Date.now() + 30_000;
      while (worktrees(r.dir).length !== 1) {
        if (Date.now() > settled) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(worktrees(r.dir)).toHaveLength(1);
      expect(await awaitNoNewLeftovers(tmpBefore)).toEqual([]);
      let reports: string[] = [];
      try {
        reports = readdirSync(path.join(home, ".hades", "reports"));
      } catch {
        reports = [];
      }
      expect(reports).toEqual([]);
    } finally {
      session.kill();
    }
  }, 180_000);
});
