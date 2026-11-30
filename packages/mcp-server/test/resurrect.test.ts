import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answer, createFakeLlm } from "../../engine/test/helpers/fake-llm.js";
import { git, makeRepo, type CommitSpec, type TestRepo } from "../../engine/test/helpers/repo.js";
import { repoId } from "../../engine/src/cache/repo-id.js";
import { LlmHttpError, LlmNetworkError } from "../../engine/src/llm/client.js";
import { isPidDead } from "../../engine/src/summon/stale.js";
import { currentProcessOwnerIdentity, hadesLockReason } from "../../engine/src/summon/owner-identity.js";
import { UNTRUSTED_LABEL } from "../src/summary/untrusted.js";
import { jsonBytes } from "../src/budget.js";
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

function repo(specs: CommitSpec[]): TestRepo {
  const r = makeRepo(specs);
  repos.push(r);
  return r;
}

const PKG = '{"name":"x","scripts":{"test":"node check.mjs"}}\n';
const CHECK_PASS = `process.exit(0);\n`;
const CHECK_BUG = `import fs from "node:fs";
if (fs.readFileSync("src/a.js", "utf8").includes("BUG")) { console.log("bug present"); process.exit(1); }
`;

const byMessage = () =>
  createFakeLlm((user) => (user.includes("fix: ") ? answer(true, "it fixes a bug") : answer(false, "not a fix")));

/** Small diff-review fixture with a real BUG check. Scanned newest-first: feat, fix b, fix a. */
function smallBugRepo() {
  return repo([
    {
      message: "init",
      files: { "package.json": PKG, "check.mjs": CHECK_BUG, "src/a.js": "const a = 'BUG';\n", "src/b.js": "const b = 'BUGB';\n" },
    },
    { message: "fix: a", files: { "src/a.js": "const a = 'ok';\n" } },
    { message: "fix: b", files: { "src/b.js": "const b = 'ok';\n" } },
    { message: "feat: unrelated", files: { "src/c.js": "const c = 1;\n" } },
  ]);
}

/** Message-mode fixture (>50 scanned commits, 3 rule matches) with a trivial check. */
function messageModeRepo() {
  const specs: CommitSpec[] = [
    { message: "init", files: { "package.json": PKG, "check.mjs": CHECK_PASS, "src/a.js": "v0\n" } },
  ];
  for (let i = 0; i < 49; i++) {
    specs.push({ message: `update stuff ${i}`, files: { "src/a.js": `v${i + 1}\n` } });
  }
  // Each fix touches its own file so every reverse-apply is clean.
  specs.push(
    { message: "fix crash one", files: { "src/one.js": "fix1\n" } },
    { message: "fix crash two", files: { "src/two.js": "fix2\n" } },
    { message: "fix crash three", files: { "src/three.js": "fix3\n" } },
  );
  return repo(specs);
}

type ResurrectData = {
  status: string;
  confirmation: string;
  baseSha: string;
  entries: Array<{
    sha: string;
    message: string;
    label: string;
    lostReason?: string;
    filesReverted: string[];
    llmReason: string;
    testOutputExcerpt: string;
    truncated?: boolean;
    excerptOmitted?: boolean;
  }>;
  unguarded: Array<{ sha: string; message: string; files: string[] }>;
  totals: { escaped: number; buried: number; lost: number; unguarded: number; processed: number; staleCleaned: number };
  warnings: string[];
  baseline?: { reason?: string; excerpt: string };
  reportPath: string | null;
  note?: string;
};

async function callResurrect(
  deps: Parameters<typeof connect>[0],
  args: Record<string, unknown>,
): Promise<{ result: Awaited<ReturnType<import("@modelcontextprotocol/sdk/client/index.js").Client["callTool"]>>; data: ResurrectData; text: string; close: () => Promise<void> }> {
  const { client, close } = await connect(deps);
  try {
    const result = await client.callTool({ name: "resurrect", arguments: args });
    return {
      result,
      data: result.structuredContent as ResurrectData,
      text: (result.content as Array<{ text: string }>)[0]!.text,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

describe("resurrect rules path", () => {
  it("summons message-rule fixes with no LLM", async () => {
    const r = messageModeRepo();
    const home = tempDir("hades-home-");
    const { result, data, text, close } = await callResurrect({ hadesHome: home }, { repo: r.dir });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.status).toBe("ok");
      expect(data.confirmation).toBe("rules");
      expect(data.entries.map((e) => e.message)).toEqual(["fix crash three", "fix crash two", "fix crash one"]);
      expect(data.entries.every((e) => e.label === "escaped")).toBe(true);
      expect(text).toContain("chosen by rules (no LLM configured)");
      expect(text).toContain("Escaped soul: 3");
      expect(text).toContain(UNTRUSTED_LABEL);
      expect(text).toContain("The Underworld report:");
      expect(typeof data.reportPath).toBe("string");
      // Saved report exists on disk.
      expect(JSON.parse(readFileSync(data.reportPath as string, "utf8")).entries).toHaveLength(3);
    } finally {
      await close();
    }
  });
});

describe("resurrect host path", () => {
  it("summons exactly the chosen SHAs and skips the LLM", async () => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const fake = byMessage();
    const target = r.shas[2]!;
    const { result, data, text, close } = await callResurrect({ hadesHome: home, llm: fake }, { repo: r.dir, shas: [target] });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.confirmation).toBe("host");
      expect(fake.calls).toHaveLength(0);
      expect(data.entries.map((e) => e.sha)).toEqual([target]);
      expect(data.entries[0]!.llmReason).toBe("chosen by the host");
      expect(text).toContain("chosen by the host");
    } finally {
      await close();
    }
  });

  it("summons every chosen fix when shas is given without a limit", async () => {
    const specs: CommitSpec[] = [
      { message: "init", files: { "package.json": PKG, "check.mjs": CHECK_PASS, "src/a.js": "v0\n" } },
    ];
    for (let i = 0; i < 7; i++) {
      specs.push({ message: `chore ${i}`, files: { "src/a.js": `v${i + 1}\n` } });
    }
    const r = repo(specs);
    const home = tempDir("hades-home-");
    const shas = r.shas.slice(1);
    const { result, data, close } = await callResurrect({ hadesHome: home }, { repo: r.dir, shas });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.entries).toHaveLength(7);
    } finally {
      await close();
    }
  });

  it("rejects unknown SHAs naming them", async () => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const { result, close } = await callResurrect({ hadesHome: home }, { repo: r.dir, shas: ["deadbee"] });
    try {
      expect(result.isError).toBe(true);
      expect((result.content as Array<{ text: string }>)[0]!.text).toMatch(/unknown deadbee/);
    } finally {
      await close();
    }
  });
});

describe("resurrect LLM path", () => {
  it("confirms with the LLM and keeps Secret content out of prompts", async () => {
    const secret = `HADES-SECRET-${Date.now().toString(36)}`;
    const r = repo([
      {
        message: "init",
        files: {
          "package.json": PKG,
          "check.mjs": CHECK_PASS,
          ".env": `SECRET=${secret}\n`,
          "server.pem": `KEY ${secret}\n`,
          "src/a.ts": "v1\n",
        },
      },
      {
        message: "fix login",
        files: {
          ".env": `SECRET=${secret}\nMODE=prod\n`,
          "server.pem": `KEY ${secret}\nEXTRA=x\n`,
          "src/a.ts": "v2\n",
        },
      },
    ]);
    const home = tempDir("hades-home-");
    const fake = createFakeLlm([answer(true, "it fixes a bug")]);
    const { result, data, close } = await callResurrect({ hadesHome: home, llm: fake }, { repo: r.dir });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.confirmation).toBe("llm");
      expect(data.entries).toHaveLength(1);
      expect(fake.calls.length).toBeGreaterThan(0);
      for (const call of fake.calls) {
        expect(call.user).not.toContain(secret);
        expect(call.system).not.toContain(secret);
      }
      expect(fake.calls.some((call) => call.user.includes("secret file omitted"))).toBe(true);
      const text = JSON.stringify(result.structuredContent) + (result.content as Array<{ text: string }>)[0]!.text;
      expect(text).not.toContain(secret);
    } finally {
      await close();
    }
  });

  it("uses the default limit of 5", async () => {
    const specs: CommitSpec[] = [
      { message: "init", files: { "package.json": PKG, "check.mjs": CHECK_PASS, "src/a.js": "v0\n" } },
    ];
    for (let i = 0; i < 7; i++) {
      specs.push({ message: `fix: thing ${i}`, files: { "src/a.js": `v${i + 1}\n` } });
    }
    const r = repo(specs);
    const home = tempDir("hades-home-");
    const fake = createFakeLlm([answer(true, "yes")]);
    const { result, data, close } = await callResurrect({ hadesHome: home, llm: fake }, { repo: r.dir });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.entries).toHaveLength(5);
    } finally {
      await close();
    }
  });

  it.each([
    ["auth", () => new LlmHttpError(401, ""), /401/],
    ["network", () => new LlmNetworkError("down"), /transport/],
    ["invalid answer", () => "not json", /invalid answer/],
  ])("falls back to rules on LLM %s failure", async (_label, reply, warningPattern) => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const key = `HADES-KEY-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const previous = process.env["HADES_LLM_API_KEY"];
    process.env["HADES_LLM_API_KEY"] = key;
    const fake = createFakeLlm([reply()]);
    try {
      const { result, data, text, close } = await callResurrect({ hadesHome: home, llm: fake }, { repo: r.dir });
      try {
        expect(result.isError).toBeFalsy();
        expect(data.confirmation).toBe("rules");
        expect(data.entries.map((e) => e.message)).toEqual(["fix: b", "fix: a"]);
        expect(data.warnings.some((w) => warningPattern.test(w))).toBe(true);
        const blob = JSON.stringify(result.structuredContent) + text;
        expect(blob).not.toContain(key);
      } finally {
        await close();
      }
    } finally {
      if (previous === undefined) delete process.env["HADES_LLM_API_KEY"];
      else process.env["HADES_LLM_API_KEY"] = previous;
    }
  });
});

describe("resurrect edge cases", () => {
  it("reports baseline-failed with zero LLM calls", async () => {
    const r = repo([
      { message: "init", files: { "package.json": PKG, "check.mjs": "process.exit(1);\n", "src/a.js": "v1\n" } },
      { message: "fix other", files: { "src/b.js": "w\n" } },
    ]);
    const home = tempDir("hades-home-");
    const fake = byMessage();
    const { result, data, text, close } = await callResurrect({ hadesHome: home, llm: fake }, { repo: r.dir });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.status).toBe("baseline-failed");
      expect(fake.calls).toHaveLength(0);
      expect(data.entries).toEqual([]);
      expect(text).toContain("Baseline failed:");
    } finally {
      await close();
    }
  });

  it("reports no-tests with unguarded fixes and no worktree", async () => {
    const r = repo([
      { message: "init", files: { "check.mjs": CHECK_PASS, "src/a.js": "v1\n" } },
      { message: "fix a", files: { "src/a.js": "v2\n" } },
    ]);
    const home = tempDir("hades-home-");
    const { result, data, text, close } = await callResurrect({ hadesHome: home }, { repo: r.dir });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.status).toBe("no-tests");
      expect(data.unguarded.map((u) => u.message)).toEqual(["fix a"]);
      expect(text).toMatch(/No test suite/i);
    } finally {
      await close();
    }
  });

  it("returns reportPath null with a warning when saving fails", async () => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const file = path.join(home, "not-a-dir");
    writeFileSync(file, "x");
    const { result, data, close } = await callResurrect({ hadesHome: file }, { repo: r.dir, shas: [r.shas[2]!] });
    try {
      expect(result.isError).toBeFalsy();
      expect(data.reportPath).toBeNull();
      expect(data.warnings.some((w) => /save/i.test(w))).toBe(true);
    } finally {
      await close();
    }
  });

  it("rejects a second run while one is busy", async () => {
    const r = repo([
      {
        message: "init",
        files: {
          "package.json": PKG,
          "check.mjs": "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);\n",
          "src/a.js": "v0\n",
        },
      },
      { message: "fix slow", files: { "src/a.js": "v1\n" } },
    ]);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const first = client.callTool({ name: "resurrect", arguments: { repo: r.dir, shas: [r.shas[1]!] } });
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const busy = await client.callTool({ name: "resurrect", arguments: { repo: r.dir, shas: [r.shas[1]!] } });
      expect(busy.isError).toBe(true);
      expect((busy.content as Array<{ text: string }>)[0]!.text).toMatch(/already running/);
      const done = await first;
      expect(done.isError).toBeFalsy();
    } finally {
      await close();
    }
  });

  it("sends an increasing progress sequence without test output", async () => {
    const marker = "test-output-marker-xyz";
    const r = repo([
      { message: "init", files: { "package.json": PKG, "check.mjs": `console.log("${marker}");\n`, "src/a.js": "v0\n" } },
      { message: "fix one", files: { "src/a.js": "v1\n" } },
      { message: "fix two", files: { "src/a.js": "v2\n" } },
    ]);
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      const seen: Array<{ progress?: unknown; total?: unknown; message?: unknown }> = [];
      const result = await client.callTool(
        { name: "resurrect", arguments: { repo: r.dir, shas: [r.shas[1]!, r.shas[2]!] } },
        undefined,
        { onprogress: (p) => seen.push({ progress: p.progress, total: p.total, message: p.message }) },
      );
      expect(result.isError).toBeFalsy();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.map((s) => s.progress)).toEqual(seen.map((_, i) => i + 1));
      // Total is 4 + 2 * fixes (every emitted event), so the last progress equals it.
      expect(seen[seen.length - 1]!.total).toBe(8);
      expect(seen[seen.length - 1]!.progress).toBe(8);
      for (const event of seen) {
        expect(String(event.message ?? "")).not.toContain(marker);
      }
      const data = result.structuredContent as ResurrectData;
      expect(data.entries.some((e) => e.testOutputExcerpt.includes(marker))).toBe(true);
    } finally {
      await close();
    }
  });

  it("keeps the tail of a 10 KB test output", async () => {
    const tail = `tail-${"t".repeat(100)}`;
    const head = `head-${"h".repeat(100)}`;
    const r = repo([
      { message: "init", files: { "package.json": PKG, "check.mjs": `console.log("${head}");\nconsole.log("z".repeat(9500));\nconsole.log("${tail}");\n`, "src/a.js": "v0\n" } },
      { message: "fix one", files: { "src/a.js": "v1\n" } },
    ]);
    const home = tempDir("hades-home-");
    const { result, data, close } = await callResurrect({ hadesHome: home }, { repo: r.dir, shas: [r.shas[1]!] });
    try {
      expect(result.isError).toBeFalsy();
      const excerpt = data.entries[0]!.testOutputExcerpt;
      // The tail survives the 2,048-char cap (npm appends its own trailing newline).
      expect(excerpt).toContain(tail);
      expect(excerpt).not.toContain(head);
      expect(excerpt).toContain("…(truncated)");
      expect(data.entries[0]!.truncated).toBe(true);
    } finally {
      await close();
    }
  });

  it("sets excerptOmitted from the end over 60 KB while the saved report keeps full excerpts", async () => {
    // 31 cleanly-reverting fixes: shaped excerpts are ~2.3 KB each, so the
    // result passes 60 KB and excerpts are omitted from the last entry back.
    const specs: CommitSpec[] = [
      { message: "init", files: { "package.json": PKG, "check.mjs": `console.log("y".repeat(10000));\n`, "src/a.js": "v0\n" } },
    ];
    for (let i = 0; i < 31; i++) {
      specs.push({ message: `chore ${i}`, files: { [`src/f${i}.js`]: `v${i}\n` } });
    }
    const r = repo(specs);
    const home = tempDir("hades-home-");
    const shas = r.shas.slice(1);
    expect(shas).toHaveLength(31);
    // 31 summons outlast the client's default 60 s request timeout.
    const { client, close: open } = await connect({ hadesHome: home });
    let result: Awaited<ReturnType<typeof client.callTool>>;
    let data: ResurrectData;
    let close = open;
    try {
      result = await client.callTool(
        { name: "resurrect", arguments: { repo: r.dir, shas } },
        undefined,
        { timeout: 600_000 },
      );
      data = result.structuredContent as ResurrectData;
      expect(result.isError).toBeFalsy();
      expect(jsonBytes(result.structuredContent)).toBeLessThanOrEqual(60 * 1024);
      const omitted = data.entries.filter((e) => e.excerptOmitted);
      expect(omitted.length).toBeGreaterThan(0);
      // Omission proceeds from the last entry backwards.
      expect(data.entries[data.entries.length - 1]!.excerptOmitted).toBe(true);
      expect(data.note).toMatch(new RegExp(`truncated, ${omitted.length} more excerpts`));
      // The saved report keeps the full excerpts: read the file itself,
      // since resurrection_report shapes excerpts the same way.
      const onDisk = JSON.parse(readFileSync(data.reportPath as string, "utf8")) as {
        entries: Array<{ testOutputExcerpt: string; excerptOmitted?: boolean }>;
      };
      expect(onDisk.entries).toHaveLength(31);
      for (const entry of onDisk.entries) {
        // Full engine excerpts (up to its 4000-char excerptChars), unshaped.
        expect(entry.testOutputExcerpt.length).toBeGreaterThan(3000);
        expect(entry.excerptOmitted).toBeUndefined();
      }
      const { client: reportClient, close: close2 } = await connect({ hadesHome: home });
      try {
        const saved = await reportClient.callTool({ name: "resurrection_report", arguments: { repo: r.dir } });
        expect(saved.isError).toBeFalsy();
        const savedData = saved.structuredContent as { found: boolean; entries: unknown[]; path: string };
        expect(savedData.found).toBe(true);
        expect(savedData.entries).toHaveLength(31);
        expect(savedData.path).toBe(data.reportPath);
      } finally {
        await close2();
      }
    } finally {
      await close();
    }
  }, 300_000);

  it("resurrection_report reads the saved report", async () => {
    const r = messageModeRepo();
    const home = tempDir("hades-home-");
    const first = await connect({ hadesHome: home });
    let savedPath: string;
    try {
      const result = await first.client.callTool({ name: "resurrect", arguments: { repo: r.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as ResurrectData;
      expect(data.confirmation).toBe("rules");
      savedPath = data.reportPath as string;
    } finally {
      await first.close();
    }
    const second = await connect({ hadesHome: home });
    try {
      const result = await second.client.callTool({ name: "resurrection_report", arguments: { repo: r.dir } });
      expect(result.isError).toBeFalsy();
      const data = result.structuredContent as { found: boolean; path: string; confirmation: string; entries: unknown[] };
      expect(data.found).toBe(true);
      expect(data.path).toBe(savedPath);
      expect(data.confirmation).toBe("rules");
      expect(data.entries).toHaveLength(3);
    } finally {
      await second.close();
    }
  });

  it("rejects invalid input", async () => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const { client, close } = await connect({ hadesHome: home });
    try {
      expect((await client.callTool({ name: "resurrect", arguments: {} })).isError).toBe(true);
      expect((await client.callTool({ name: "resurrect", arguments: { repo: 42 } })).isError).toBe(true);
      expect(
        (await client.callTool({ name: "resurrect", arguments: { repo: r.dir, limit: 0 } })).isError,
      ).toBe(true);
      expect(
        (await client.callTool({ name: "resurrect", arguments: { repo: r.dir, shas: ["xyz"] } })).isError,
      ).toBe(true);
      expect(
        (await client.callTool({ name: "resurrect", arguments: { repo: r.dir, extra: 1 } })).isError,
      ).toBe(true);
    } finally {
      await close();
    }
  });

  it("removes a locked hades-summon-* worktree with a dead pid at run start", async () => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const identity = await currentProcessOwnerIdentity();
    expect(identity).toBeDefined();
    const dead = spawn(process.execPath, ["-e", ""]);
    const deadPid: number = await new Promise((resolve) => {
      const pid = dead.pid!;
      dead.on("close", () => resolve(pid));
    });
    expect(isPidDead(deadPid)).toBe(true);
    const staleDir = path.join(os.tmpdir(), `hades-summon-stale-${Date.now().toString(36)}`);
    const norm = (p: string): string => p.replace(/\\/g, "/");
    git(r.dir, "worktree", "add", "--detach", staleDir, r.shas[r.shas.length - 1]!);
    try {
      git(r.dir, "worktree", "lock", "--reason", hadesLockReason(deadPid, identity!), staleDir);
      const listed = execFileSync("git", ["worktree", "list", "--porcelain"], {
        cwd: r.dir,
        encoding: "utf8",
      });
      expect(norm(listed)).toContain(norm(staleDir));

      const { result, data, close } = await callResurrect(
        { hadesHome: home },
        { repo: r.dir, shas: [r.shas[2]!] },
      );
      try {
        expect(result.isError).toBeFalsy();
        expect(data.entries).toHaveLength(1);
        expect(data.totals.staleCleaned).toBe(1);
        const after = execFileSync("git", ["worktree", "list", "--porcelain"], {
          cwd: r.dir,
          encoding: "utf8",
        });
        expect(norm(after)).not.toContain(norm(staleDir));
        expect(existsSync(staleDir)).toBe(false);
      } finally {
        await close();
      }
    } finally {
      try {
        git(r.dir, "worktree", "unlock", staleDir);
      } catch {
        // Already unlocked or removed by the run.
      }
      try {
        git(r.dir, "worktree", "remove", "--force", staleDir);
      } catch {
        // Already removed by the run.
      }
    }
  });
});

describe("resurrect suggested tests", () => {
  /** Confirms "fix:" commits by message; answers a test request (nonce-marked prompt) with a test. */
  const suggestingLlm = () =>
    createFakeLlm((user) =>
      user.includes("<<<DATA-")
        ? JSON.stringify({
            path: "test/b.regression.test.js",
            code: "test('b', () => {});\n",
            explanation: "Fails while b holds the bug marker.",
          })
        : user.includes("fix: ")
          ? answer(true, "it fixes a bug")
          : answer(false, "not a fix"),
    );

  it("returns Test context, a suggested test, the reminder line and the per-repo report path", async () => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const fixB = r.shas[2]!;
    const { result, data, text, close } = await callResurrect(
      { hadesHome: home, llm: suggestingLlm() },
      { repo: r.dir, shas: [fixB], suggestTests: true },
    );
    try {
      expect(result.isError).toBeFalsy();
      const entry = data.entries[0] as ResurrectData["entries"][number] & {
        testContext?: { sha: string; testCommand: string; fixDiff: string };
        suggestedTest?: { path: string; added: boolean; verification: string; code: string };
      };
      expect(entry.label).toBe("escaped");
      expect(entry.testContext).toMatchObject({ sha: fixB });
      expect(entry.testContext!.fixDiff).toContain("src/b.js");
      expect(entry.suggestedTest).toMatchObject({
        path: "test/b.regression.test.js",
        added: false,
        verification: "not-run",
      });
      expect(text).toContain("suggested test: test/b.regression.test.js");
      expect(text).toContain("Hades shows suggested tests; it never adds them to your repo.");
      // New layout: <home>/<repo-id>/reports/<file>.json
      const reportPath = data.reportPath as string;
      expect(path.basename(path.dirname(reportPath))).toBe("reports");
      expect(path.basename(path.dirname(path.dirname(reportPath)))).toBe(repoId(r.dir));
      // Nothing was added to the repo.
      expect(git(r.dir, "status", "--porcelain").trim()).toBe("");
      expect(existsSync(path.join(r.dir, "test", "b.regression.test.js"))).toBe(false);
    } finally {
      await close();
    }
  });

  it("without suggestTests: Test context only, no reminder line", async () => {
    const r = smallBugRepo();
    const home = tempDir("hades-home-");
    const { data, text, close } = await callResurrect(
      { hadesHome: home, llm: suggestingLlm() },
      { repo: r.dir, shas: [r.shas[2]!] },
    );
    try {
      const entry = data.entries[0] as { testContext?: unknown; suggestedTest?: unknown };
      expect(entry.testContext).toBeDefined();
      expect(entry.suggestedTest).toBeUndefined();
      expect(text).not.toContain("never adds them");
    } finally {
      await close();
    }
  });

  it("shows the reminder line when suggestTests is on, even without an LLM", async () => {
    const r = messageModeRepo();
    const home = tempDir("hades-home-");
    const { text, close } = await callResurrect(
      { hadesHome: home, llm: null },
      { repo: r.dir, suggestTests: true },
    );
    try {
      expect(text.split("\n").length).toBeLessThanOrEqual(16);
      expect(text).toContain("Hades shows suggested tests; it never adds them to your repo.");
    } finally {
      await close();
    }
  });

  it("describes the new report location and that suggested tests are only shown", async () => {
    const { client, close } = await connect({});
    try {
      const tools = (await client.listTools()).tools;
      const desc = (name: string) => tools.find((t) => t.name === name)!.description!;
      expect(desc("resurrect")).toContain("~/.hades/<repo-id>/reports");
      expect(desc("resurrect")).not.toContain("~/.hades/reports");
      expect(desc("resurrect")).toContain("never added to your repo");
      for (const name of ["rank_haunted", "resurrection_report"]) {
        expect(desc(name)).toContain("tidy Hades's own storage under ~/.hades");
        expect(desc(name)).toContain("never changes the repo");
      }
      expect(desc("ask_history")).toContain("GitHub Enterprise");
      for (const tool of tools) expect(tool.description).not.toMatch(/gitlab/i);
      const schema = tools.find((t) => t.name === "resurrect")!.inputSchema as { properties: Record<string, unknown> };
      expect(Object.keys(schema.properties)).toContain("suggestTests");
    } finally {
      await close();
    }
  });
});