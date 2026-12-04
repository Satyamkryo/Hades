// Real-repo check for the Archive (spec: archive-cerberus, task 14.1, requirement 24.1).
//
//   npm run archive-check -- write
//   npm run archive-check -- finish <clone>
//
// Phase `write` clones E:\demo\dayjs with `git clone --no-hardlinks` into a
// `hades-archive-check-*` folder, records a full snapshot (listing, status,
// HEAD), calls `archive_preview` and `archive_write` through the built server
// over stdio, confirms that only the Archive files (and folders) differ from
// the recording, prints the clone path and the Risky file to edit, and keeps
// the clone. Phase `finish <clone>` makes one commit in the clone, previews
// (expecting `update`) and writes, resets the clone to the recorded HEAD,
// calls `archive_remove`, confirms the clone matches the recording (the
// folders Hades created are gone), then deletes the clone and its Repo folder
// and prints the results. E:\demo\dayjs itself is never changed.
// Back up ~/.hades first: this script writes Stored previews and records there.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonicalRoot } from "../packages/engine/src/cache/repo-id.js";
import { ARCHIVE_FILES } from "../packages/engine/src/archive/files.js";
import { defaultHadesHome, repoFolder } from "../packages/engine/src/home/layout.js";
import { compareSnapshots, takeSnapshot, type RepoSnapshot } from "./judgment-check-lib.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "mcp-server", "dist", "index.js");
const TIMEOUT = 15 * 60 * 1000;

type Structured = Record<string, unknown>;

let failures = 0;
const problems: string[] = [];

function fail(message: string): void {
  failures += 1;
  problems.push(message);
  console.log(`FAIL: ${message}`);
}

/** Repo-location overrides that would redirect git away from `cwd`. */
const GIT_REPO_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG"] as const;

/** Env for git child processes and the server: ambient `GIT_*` repo overrides stripped. */
function cleanGitEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && !(GIT_REPO_ENV as readonly string[]).includes(k)) env[k] = v;
  }
  return env;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function envWithoutLlm(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(cleanGitEnv())) {
    if (v !== undefined && !k.startsWith("HADES_LLM_")) env[k] = v;
  }
  return env;
}

function serializeSnapshot(snap: RepoSnapshot): string {
  return JSON.stringify({
    head: snap.head,
    status: snap.status,
    index: snap.index,
    listing: [...snap.listing],
    shared: [...snap.shared],
    worktrees: snap.worktrees,
    worktree: [...snap.worktree],
  });
}

function deserializeSnapshot(raw: string): RepoSnapshot {
  const parsed = JSON.parse(raw) as {
    head: string;
    status: string;
    index: RepoSnapshot["index"];
    listing: [string, string][];
    shared: [string, string][];
    worktrees: string;
    worktree: [string, string][];
  };
  return {
    head: parsed.head,
    status: parsed.status,
    index: parsed.index,
    listing: new Map(parsed.listing),
    shared: new Map(parsed.shared),
    indexBytes: null,
    worktrees: parsed.worktrees,
    worktree: new Map(parsed.worktree),
  };
}

function recordPathFor(clone: string): string {
  return `${clone}-record.json`;
}

async function call(
  client: Client,
  label: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; data: Structured | undefined }> {
  const t0 = Date.now();
  try {
    const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: TIMEOUT })) as {
      isError?: boolean;
      content?: { text?: string }[];
      structuredContent?: Structured;
    };
    const text = result.content?.map((c) => c.text ?? "").join("\n") ?? "";
    console.log(`\n=== ${label} (${name}) ${((Date.now() - t0) / 1000).toFixed(1)}s${result.isError ? " [isError]" : ""}\n${text}`);
    return { isError: result.isError === true, text, data: result.structuredContent };
  } catch (error) {
    const text = `threw: ${error instanceof Error ? error.message : String(error)}`;
    console.log(`\n=== ${label} (${name}) ${((Date.now() - t0) / 1000).toFixed(1)}s [threw]\n${text}`);
    return { isError: true, text, data: undefined };
  }
}

async function main(): Promise<void> {
  const [phase, cloneArg] = process.argv.slice(2);
  if (phase !== "write" && phase !== "finish") {
    throw new Error("usage: npm run archive-check -- write | finish <clone>");
  }
  if (!existsSync(serverEntry)) throw new Error("The server is not built. Run `npm run build` first.");
  const dayjs = "E:\\demo\\dayjs";
  if (!existsSync(path.join(dayjs, ".git"))) throw new Error(`Not a git checkout: ${dayjs}`);
  const hadesHome = defaultHadesHome();
  console.log(`Hades home: ${hadesHome} (back it up before running this check)`);

  const dayjsStart = takeSnapshot(dayjs);
  const env = envWithoutLlm();
  const client = new Client({ name: "hades-archive-check", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], env, stderr: "inherit" });
  try {
    await client.connect(transport);

    if (phase === "write") {
      const clone = path.join(os.tmpdir(), `hades-archive-check-${randomBytes(4).toString("hex")}`);
      execFileSync("git", ["clone", "--no-hardlinks", "--quiet", dayjs, clone], {
        stdio: "inherit",
        env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      });
      // Baseline after the script's own clone: the comparison below must see
      // exactly the Archive file plus its status change, nothing else.
      const recorded = takeSnapshot(clone);
      writeFileSync(recordPathFor(clone), serializeSnapshot(recorded));

      const preview = await call(client, "clone archive_preview", "archive_preview", { repo: clone });
      if (preview.isError || preview.data === undefined) {
        fail(`archive_preview failed: ${preview.text}`);
      } else if ((preview.data["empty"] as boolean) === true) {
        fail(`archive_preview returned empty: ${preview.text}`);
      } else {
        const previewId = preview.data["previewId"] as string;
        const written = await call(client, "clone archive_write", "archive_write", {
          repo: clone,
          previewId,
          confirm: true,
        });
        if (written.isError) {
          fail(`archive_write failed: ${written.text}`);
        } else {
          const after = takeSnapshot(clone);
          const cmp = compareSnapshots(recorded, after);
          const expectedAdded = ARCHIVE_FILES.map((f) => `worktree file added: ${f.relPath}`);
          const expected = new Set(["git status changed", ...expectedAdded]);
          const archiveOnly =
            cmp.differences.length > 0 &&
            cmp.differences.every((d) => expected.has(d)) &&
            expectedAdded.every((d) => cmp.differences.includes(d));
          console.log(`\nClone: ${clone}`);
          console.log(`Record: ${recordPathFor(clone)}`);
          console.log(`Recorded HEAD: ${recorded.head}`);
          console.log(`Comparison after write: ${cmp.differences.length === 0 ? "UNCHANGED (unexpected: the Archive files should be new)" : cmp.differences.join("; ")}`);
          if (cmp.differences.length === 0 || !archiveOnly) {
            fail(`after archive_write the clone differs outside the Archive files: ${cmp.differences.join("; ")}`);
          }
          const files = (preview.data["files"] as { path: string }[] | undefined) ?? [];
          console.log(`Archive files: ${files.map((f) => f.path).join(", ") || "none"}`);
          console.log(`Open the clone in Kiro IDE and edit one Risky file named in the Steering file with one prompt; record whether a warning appeared.`);
          console.log(`Then run: npm run archive-check -- finish ${clone}`);
        }
      }
    } else {
      const clone = cloneArg ?? "";
      if (clone === "") throw new Error("finish needs the clone path printed by the write phase");
      const recordFile = recordPathFor(clone);
      if (!existsSync(recordFile)) throw new Error(`No record file: ${recordFile}`);
      const recorded = deserializeSnapshot(readFileSync(recordFile, "utf8"));

      // One new commit in the clone.
      const tracked = git(clone, ["ls-files"]).split("\n").map((s) => s.trim()).filter((s) => s !== "" && /\.(js|ts|mjs|cjs)$/.test(s));
      const target = tracked.sort()[0];
      if (target === undefined) {
        fail("the clone has no JavaScript or TypeScript file to commit");
      } else {
        git(clone, ["commit", "--quiet", "--allow-empty", "-m", "archive-check: one new commit"]);
        const preview = await call(client, "clone archive_preview (after commit)", "archive_preview", { repo: clone });
        if (preview.isError || preview.data === undefined) {
          fail(`archive_preview after the commit failed: ${preview.text}`);
        } else {
          const actions = ((preview.data["files"] as { action: string }[] | undefined) ?? []).map((f) => f.action);
          if (!actions.includes("update")) fail(`archive_preview after the commit should expect update, got: ${actions.join(", ")}`);
          const previewId = preview.data["previewId"] as string | undefined;
          if (previewId === undefined) {
            fail("archive_preview after the commit returned no previewId");
          } else {
            const written = await call(client, "clone archive_write (after commit)", "archive_write", {
              repo: clone,
              previewId,
              confirm: true,
            });
            if (written.isError) fail(`archive_write after the commit failed: ${written.text}`);
          }
        }
        git(clone, ["reset", "--hard", "--quiet", recorded.head]);
      }

      // Re-baseline after the script's own git commands (commit, reset): the
      // recorded index bytes and mtime predate them, but tracked state is back
      // at the recorded HEAD, so only the Archive files still differ.
      const postReset = takeSnapshot(clone);
      if (postReset.head !== recorded.head) {
        fail(`after reset the clone HEAD is ${postReset.head}, expected ${recorded.head}`);
      }

      const removed = await call(client, "clone archive_remove", "archive_remove", { repo: clone, confirm: true });
      if (removed.isError) {
        fail(`archive_remove failed: ${removed.text}`);
      } else {
        const after = takeSnapshot(clone);
        const cmp = compareSnapshots(postReset, after);
        const expectedRemoved = [...postReset.worktree.keys()]
          .filter((p) => ARCHIVE_FILES.some((f) => f.relPath === p))
          .map((p) => `worktree file removed: ${p}`);
        const expected = new Set(["git status changed", ...expectedRemoved]);
        const unexpected = cmp.differences.filter((d) => !expected.has(d));
        const missing = [...expected].filter((d) => !cmp.differences.includes(d));
        const line = cmp.differences.length === 0
          ? `UNCHANGED${cmp.allowed.length > 0 ? ` (allowed: ${cmp.allowed.join("; ")})` : ""}`
          : `CHANGED: ${cmp.differences.join("; ")}`;
        console.log(`\nClone: ${clone}`);
        console.log(`Comparison after remove: ${line}`);
        if (unexpected.length > 0 || missing.length > 0) {
          fail(`after archive_remove the clone differs outside the Archive files: ${cmp.differences.join("; ")}`);
        }
      }

      if (path.dirname(clone) === os.tmpdir() && path.basename(clone).startsWith("hades-archive-check-")) {
        rmSync(clone, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        console.log(`Clone deleted: ${existsSync(clone) ? `NOT DELETED: ${clone}` : "yes"}`);
        if (existsSync(clone)) fail(`clone folder was not deleted: ${clone}`);
      } else {
        fail(`refused: unexpected clone path ${clone}`);
      }
      const folder = repoFolder(hadesHome, canonicalRoot(clone));
      if (folder.startsWith(hadesHome)) {
        rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        console.log(`Clone Repo folder deleted: ${existsSync(folder) ? `NOT DELETED: ${folder}` : "yes"}`);
        if (existsSync(folder)) fail(`clone Repo folder was not deleted: ${folder}`);
      }
      rmSync(recordFile, { force: true });
    }
  } catch (error) {
    fail(`the check stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    const pid = transport.pid;
    await Promise.race([client.close().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
    if (pid !== null) killTree(pid);
    await new Promise((r) => setTimeout(r, 2000));
  }

  const dayjsEnd = takeSnapshot(dayjs);
  const dayjsCmp = compareSnapshots(dayjsStart, dayjsEnd);
  if (dayjsCmp.differences.length > 0) fail(`E:\\demo\\dayjs changed: ${dayjsCmp.differences.join("; ")}`);
  else console.log(`\nE:\\demo\\dayjs: UNCHANGED`);

  console.log(`\nfailures: ${failures}`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
