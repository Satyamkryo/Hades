import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePropertyRuns } from "../../engine/test/helpers/property-runs.js";
import { makeRepo, type TestRepo } from "../../engine/test/helpers/repo.js";
import { connect } from "./helpers/client.js";
import { setupCleanEnv } from "./helpers/env.js";
import { awaitNoNewLeftovers, summonLeftovers } from "./helpers/leftovers.js";

setupCleanEnv();

const RUNS = parsePropertyRuns(process.env["HADES_PROPERTY_RUNS"]);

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

// Baseline and every summon block ~20 s so an abort can land mid-phase.
const SLOW_CHECK = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);\n`;

function slowRepo(): TestRepo {
  const r = makeRepo([
    {
      message: "init",
      files: {
        "package.json": '{"name":"x","scripts":{"test":"node check.mjs"}}\n',
        "check.mjs": SLOW_CHECK,
        "src/a.js": "v0\n",
      },
    },
    { message: "fix slow", files: { "src/a.js": "v1\n" } },
  ]);
  repos.push(r);
  return r;
}

function worktrees(repoDir: string): string[] {
  return execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoDir,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  })
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
}



function reports(repoHome: string): string[] {
  try {
    return readdirSync(path.join(repoHome, "reports"));
  } catch {
    return [];
  }
}

describe("resurrect cancellation", () => {
  it(
    "aborts mid-baseline and mid-test-run with one stderr line, no leftovers, and the next run works",
    async () => {
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true as never);
      try {
        for (let i = 0; i < RUNS; i++) {
          const midBaseline = i % 2 === 0;
          // Leftovers are judged against what already existed before this iteration started.
          const tmpBefore = summonLeftovers();
          const r = slowRepo();
          const home = tempDir("hades-home-");
            const { client, slot, close } = await connect({ hadesHome: home });
            try {
              const seen: string[] = [];
              const controller = new AbortController();
            const pending = client.callTool(
              { name: "resurrect", arguments: { repo: r.dir, shas: [r.shas[1]!] } },
              undefined,
              {
                signal: controller.signal,
                onprogress: (p: { message?: unknown }) => {
                  if (typeof p.message === "string") seen.push(p.message);
                },
              },
            );
            pending.catch(() => undefined);
            const want = midBaseline ? "Running baseline tests" : "Summoning 1 of 1";
            const deadline = Date.now() + 30_000;
            while (!seen.some((message) => message.includes(want))) {
              if (Date.now() > deadline) throw new Error(`never saw progress: ${want}`);
              await new Promise((resolve) => setTimeout(resolve, 200));
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
            const before = errSpy.mock.calls.length;
            controller.abort();
            await expect(pending).rejects.toThrow();
            // Settle: the slot frees only after the engine removed worktrees,
            // and the cancel line is logged before release, so every
            // assertion below is stable once the slot is free.
            const settled = Date.now() + 60_000;
            while (slot.current !== undefined) {
              if (Date.now() > settled) {
                const state = slot.current;
                throw new Error(
                  `slot did not free after abort (repo=${state?.repo} ` +
                    `slotAborted=${state?.controller.signal.aborted} ` +
                    `worktrees=${JSON.stringify(worktrees(r.dir))} ` +
                    `leftovers=${JSON.stringify(summonLeftovers().filter((n) => !tmpBefore.includes(n)))})`,
                );
              }
              await new Promise((resolve) => setTimeout(resolve, 200));
            }
            expect(worktrees(r.dir)).toHaveLength(1);
            // Unregistration lands before the folder removal finishes, so poll
            // briefly; anything left with content afterwards is a real leak.
            expect(await awaitNoNewLeftovers(tmpBefore)).toEqual([]);
            expect(reports(home)).toEqual([]);
            const lines = errSpy.mock.calls
              .slice(before)
              .map((call) => String(call[0]))
              .filter((line) => line.includes("cancelled"));
            expect(lines).toHaveLength(1);
            expect(lines[0]).toContain("resurrect cancelled for");
            // The slot is free and the same server keeps working.
            const quick = makeRepo([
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
            repos.push(quick);
            const result = await client.callTool({
              name: "resurrect",
              arguments: { repo: quick.dir, shas: [quick.shas[1]!] },
            });
            expect(result.isError).toBeFalsy();
            expect(
              (result.structuredContent as { entries: unknown[] }).entries,
            ).toHaveLength(1);
          } finally {
            await close();
            r.cleanup();
            repos.splice(repos.indexOf(r), 1);
          }
        }

      } finally {
        errSpy.mockRestore();
      }
    },
    Math.max(600_000, RUNS * 120_000),
  );
});
