// Real-repo check for the MCP server (spec: mcp-server, task 15.1).
// Spawns the built server over stdio with HADES_LLM_* removed and calls each tool on real
// clones. The user's clones must be unchanged afterwards (worktree list + status --porcelain).
//
//   npm run mcp-check -- [--dayjs E:\demo\dayjs] [--colord E:\demo\colord] [--limit 2] [--cancel-ms 20000]
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "mcp-server", "dist", "index.js");

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}
const dayjs = arg("dayjs", "E:\\demo\\dayjs");
const colord = arg("colord", "E:\\demo\\colord");
const limit = Number(arg("limit", "2"));
const cancelMs = Number(arg("cancel-ms", "20000"));
const TIMEOUT = 15 * 60 * 1000;

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
}
// `worktree list` shows every linked worktree; `status --porcelain` shows every changed file.
function snapshot(repo: string): { worktrees: string; status: string } {
  return { worktrees: git(repo, ["worktree", "list"]), status: git(repo, ["status", "--porcelain"]) };
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

// Environment without HADES_LLM_* and without tokens, so the rules path is used.
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined || k.startsWith("HADES_LLM_") || k === "GITHUB_TOKEN" || k === "HADES_GITHUB_ENTERPRISE_TOKEN" || k === "GITLAB_TOKEN") continue;
  env[k] = v;
}

type Result = { isError?: boolean; content?: Array<{ type: string; text?: string }>; structuredContent?: unknown };
let failures = 0;
const rows: string[] = [];

// expected: "ok" = a normal result (isError unset); "cancelled" = the request must throw because we aborted it.
// expectStatus: when set, structuredContent.status must equal it (e.g. dayjs baseline-failed is a normal result).
type Expect = { outcome?: "ok" | "cancelled"; status?: string };

async function call(client: Client, label: string, name: string, args: Record<string, unknown>, signal?: AbortSignal, expect: Expect = {}): Promise<Result | undefined> {
  const outcome = expect.outcome ?? "ok";
  const t0 = Date.now();
  let result: Result | undefined;
  let note = "";
  try {
    result = (await client.callTool({ name, arguments: args }, undefined, { signal, timeout: TIMEOUT })) as Result;
  } catch (error) {
    note = `threw: ${error instanceof Error ? error.message : String(error)}`;
  }
  const ms = Date.now() - t0;
  const text = result?.content?.map((c) => c.text ?? "").join("\n") ?? note;
  console.log(`\n=== ${label} (${name}) ${(ms / 1000).toFixed(1)}s${result?.isError ? " [isError]" : ""}\n${text}`);
  let problem = "";
  if (outcome === "cancelled") {
    if (!note) problem = "expected cancellation but the call returned";
  } else if (note) problem = "unexpected throw";
  else if (result?.isError) problem = "unexpected isError";
  else if (expect.status !== undefined) {
    const status = (result?.structuredContent as { status?: string } | undefined)?.status;
    if (status !== expect.status) problem = `expected status ${expect.status}, got ${status ?? "none"}`;
  }
  if (problem) failures++;
  rows.push(`${label} | ${name} | ${(ms / 1000).toFixed(1)}s | ${result?.isError ? "isError" : note ? "aborted/threw" : "ok"}${problem ? ` | FAIL: ${problem}` : ""}`);
  return result;
}

async function main(): Promise<void> {
  const before = { dayjs: snapshot(dayjs), colord: snapshot(colord) };
  const client = new Client({ name: "hades-mcp-check", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], env, stderr: "inherit" });
  try {
    await client.connect(transport);
    await call(client, "dayjs summon", "summon", { repo: dayjs });
    const rank = await call(client, "dayjs rank_haunted", "rank_haunted", { repo: dayjs });
    const files = (rank?.structuredContent as { files?: Array<{ path: string }> } | undefined)?.files;
    const top = files?.[0]?.path;
    if (top) await call(client, `dayjs ask_history (${top})`, "ask_history", { repo: dayjs, file: top });
    else { failures++; console.log("\nrank_haunted returned no files; ask_history skipped"); }
    await call(client, "hades_guide", "hades_guide", { name: "summon-and-guard" });
    // The tool has no test-command input, so dayjs's default `npm test` is expected to fail its baseline.
    await call(client, "dayjs resurrect (expect baseline failed)", "resurrect", { repo: dayjs, limit }, undefined, { status: "baseline-failed" });
    await call(client, "dayjs resurrection_report", "resurrection_report", { repo: dayjs });
    await call(client, `colord resurrect limit ${limit}`, "resurrect", { repo: colord, limit });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), cancelMs);
    await call(client, `colord resurrect cancelled after ${cancelMs / 1000}s`, "resurrect", { repo: colord }, ac.signal, { outcome: "cancelled" });
    clearTimeout(timer);
    // After a cancel the server may still be removing its worktree; the next call waits for the slot.
    await call(client, "colord resurrection_report", "resurrection_report", { repo: colord });
  } finally {
    // Never leave an orphan server: close politely (bounded), then kill its process tree.
    const pid = transport.pid;
    await Promise.race([client.close().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
    if (pid !== null) killTree(pid);
  }
  await new Promise((r) => setTimeout(r, 3000));
  const after = { dayjs: snapshot(dayjs), colord: snapshot(colord) };
  for (const [name, repo] of [["dayjs", dayjs], ["colord", colord]] as const) {
    const same = before[name].worktrees === after[name].worktrees && before[name].status === after[name].status;
    console.log(`\n=== ${name} (${repo}) worktrees+status ${same ? "UNCHANGED" : "CHANGED"}`);
    console.log(`worktree list:\n${after[name].worktrees}status --porcelain:\n${after[name].status || "(clean)"}`);
    if (!same) { failures++; console.log(`BEFORE:\n${before[name].worktrees}${before[name].status}`); }
  }
  console.log(`\nSummary\n${rows.join("\n")}\nfailures: ${failures}`);
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
