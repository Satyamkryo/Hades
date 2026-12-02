// Real-repo check for Judgment (spec: judgment, task 14.1, requirement 22).
//
//   npm run build
//   npm run judgment-check -- --pr <number> [--pr-host <number>] [--range <from>..<to>] [--dayjs <path>]
//
// Starts the built MCP server over stdio with HADES_LLM_* removed (GITHUB_TOKEN is kept if set) and
// calls judge, submit_omens and judgment_report on:
//   1. a throwaway --no-hardlinks clone of E:\demo\dayjs with planted changes (uncommitted Target);
//   2. E:\demo\dayjs itself, read only: a range, a merged pull request whose head is local (local
//      diff), and, with --pr-host, a pull request whose head is not local (host diff).
// E:\demo\dayjs and the clone are snapshotted before and after; any difference fails the check
// (one allowance: the mtime of the shared index file the index points to).
// Back up ~/.hades first: this script writes Stored briefs, verdicts and cache rows there.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonicalRoot } from "../packages/engine/src/cache/repo-id.js";
import { defaultHadesHome, repoFolder } from "../packages/engine/src/home/layout.js";
import {
  buildOmenScript,
  checkSubmitResult,
  compareSnapshots,
  findMarker,
  parseArgs,
  pickSourceFiles,
  takeSnapshot,
  tallyCodes,
  type PageLike,
  type PlannedOmen,
  type RepoSnapshot,
} from "./judgment-check-lib.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "mcp-server", "dist", "index.js");
const TIMEOUT = 15 * 60 * 1000;
const RATE_LIMIT = /rate.?limit/i;

type Structured = Record<string, unknown>;
interface CallOutcome {
  isError: boolean;
  text: string;
  data: Structured | undefined;
}

interface Row {
  name: string;
  target: string;
  diffSource: string;
  files: number;
  pages: number;
  historyFiles: number;
  accepted: number;
  rejectedByCode: Record<string, number>;
  durationMs: number;
  notes: string[];
}

let failures = 0;
const problems: string[] = [];
const warnings = new Set<string>();
const allResults: { label: string; text: string }[] = [];
const toolRows: string[] = [];
let sawRateLimit = false;

function fail(message: string): void {
  failures += 1;
  problems.push(message);
  console.log(`FAIL: ${message}`);
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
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

async function call(client: Client, label: string, name: string, args: Record<string, unknown>): Promise<CallOutcome> {
  const t0 = Date.now();
  let isError = false;
  let text = "";
  let data: Structured | undefined;
  try {
    const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: TIMEOUT })) as {
      isError?: boolean;
      content?: { text?: string }[];
      structuredContent?: Structured;
    };
    isError = result.isError === true;
    text = result.content?.map((c) => c.text ?? "").join("\n") ?? "";
    data = result.structuredContent;
    allResults.push({ label, text: `${text}\n${JSON.stringify(data ?? {})}` });
  } catch (error) {
    isError = true;
    text = `threw: ${error instanceof Error ? error.message : String(error)}`;
    allResults.push({ label, text });
  }
  const ms = Date.now() - t0;
  if (RATE_LIMIT.test(text)) sawRateLimit = true;
  for (const w of (data?.["warnings"] as string[] | undefined) ?? []) {
    warnings.add(w);
    if (RATE_LIMIT.test(w)) sawRateLimit = true;
  }
  toolRows.push(`${label} | ${name} | ${(ms / 1000).toFixed(1)}s | ${isError ? "isError" : "ok"}`);
  console.log(`\n=== ${label} (${name}) ${(ms / 1000).toFixed(1)}s${isError ? " [isError]" : ""}\n${text}`);
  return { isError, text, data };
}

/** Read page 1 and every later page with the `judgmentId`. */
async function judgeAll(
  client: Client,
  label: string,
  repo: string,
  target: Record<string, unknown>,
): Promise<{ pages: Structured[]; error?: string; ms: number } | undefined> {
  const t0 = Date.now();
  const first = await call(client, `${label} page 1`, "judge", { repo, target });
  if (first.isError || first.data === undefined) return { pages: [], error: first.text, ms: Date.now() - t0 };
  const pages: Structured[] = [first.data];
  let next = first.data["nextPage"] as Record<string, unknown> | null | undefined;
  while (next !== null && next !== undefined) {
    const more = await call(client, `${label} page ${String(next["page"])}`, "judge", next);
    if (more.isError || more.data === undefined) return { pages, error: more.text, ms: Date.now() - t0 };
    pages.push(more.data);
    next = more.data["nextPage"] as Record<string, unknown> | null | undefined;
  }
  return { pages, ms: Date.now() - t0 };
}

/** The scripted Omens for one Judgment, a corrected resubmit and `judgment_report`. */
async function omenRound(client: Client, label: string, repo: string, pages: Structured[]): Promise<Pick<Row, "accepted" | "rejectedByCode" | "notes">> {
  const judgmentId = String(pages[0]!["judgmentId"]);
  const script = buildOmenScript(pages as unknown as PageLike[]);
  const notes = [...script.notes];
  const rejectedByCode: Record<string, number> = {};
  let accepted = 0;
  if (script.omens.length > 0) {
    const sent = await call(client, `${label} submit_omens`, "submit_omens", {
      judgmentId,
      omens: script.omens.map((p) => p.omen),
      summary: script.summary,
    });
    if (sent.isError || sent.data === undefined) {
      fail(`${label}: submit_omens failed: ${sent.text}`);
    } else {
      const data = sent.data as unknown as { accepted: { index: number }[]; rejected: { index: number; code: string }[] };
      accepted += data.accepted.length;
      for (const [code, n] of Object.entries(tallyCodes(data))) rejectedByCode[code] = (rejectedByCode[code] ?? 0) + n;
      for (const p of checkSubmitResult(script.omens, data)) fail(`${label}: ${p}`);
      if (script.corrected !== undefined) {
        const planned: PlannedOmen[] = [script.corrected];
        const again = await call(client, `${label} submit_omens (corrected Omen)`, "submit_omens", {
          judgmentId,
          omens: planned.map((p) => p.omen),
        });
        if (again.isError || again.data === undefined) {
          fail(`${label}: resubmit failed: ${again.text}`);
        } else {
          const d = again.data as unknown as { accepted: { index: number }[]; rejected: { index: number; code: string }[] };
          accepted += d.accepted.length;
          for (const p of checkSubmitResult(planned, d)) fail(`${label} (resubmit): ${p}`);
        }
      }
    }
  } else {
    fail(`${label}: no valid Omen could be built from this Judgment (${notes.join("; ")})`);
  }
  const report = await call(client, `${label} judgment_report`, "judgment_report", { repo });
  if (report.isError) fail(`${label}: judgment_report failed: ${report.text}`);
  else if (report.data?.["found"] !== true) fail(`${label}: judgment_report found no verdict`);
  else {
    const verdict = report.data["verdict"] as { judgmentId?: string } | undefined;
    const omens = (report.data["omens"] as unknown[] | undefined) ?? [];
    if (verdict?.judgmentId !== judgmentId) fail(`${label}: judgment_report returned another verdict (${String(verdict?.judgmentId)})`);
    else if (omens.length !== accepted) fail(`${label}: judgment_report holds ${omens.length} Omens, ${accepted} were accepted`);
  }
  return { accepted, rejectedByCode, notes };
}

function rowFrom(name: string, target: string, pages: Structured[], ms: number, round: Pick<Row, "accepted" | "rejectedByCode" | "notes">): Row {
  const first = pages[0]!;
  const files = pages.flatMap((p) => (p["files"] as { header?: { history?: unknown } }[] | undefined) ?? []);
  return {
    name,
    target,
    diffSource: String(first["diffSource"] ?? "local (not a pull request)"),
    files: ((first["index"] as unknown[] | undefined) ?? []).length,
    pages: pages.length,
    historyFiles: files.filter((f) => f.header?.history !== undefined).length,
    durationMs: ms,
    ...round,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(serverEntry)) throw new Error("The server is not built. Run `npm run build` first.");
  if (!existsSync(path.join(args.dayjs, ".git"))) throw new Error(`Not a git checkout: ${args.dayjs}`);
  const hadesHome = defaultHadesHome();
  const tokenUsed = (process.env["GITHUB_TOKEN"] ?? "") !== "";
  console.log(`Hades home: ${hadesHome} (back it up before running this check)`);
  console.log(`dayjs: ${args.dayjs}; GITHUB_TOKEN set: ${tokenUsed ? "yes" : "no"}`);

  const dayjsStart: RepoSnapshot = takeSnapshot(args.dayjs);
  const rows: Row[] = [];
  const marker = `JUDGMENT-CHECK-MARKER-${randomBytes(8).toString("hex")}`;
  const cloneDir = path.join(os.tmpdir(), `hades-judgment-check-${randomBytes(4).toString("hex")}`);
  let cloneRepoFolder: string | undefined;
  let cloneCreated = false;
  let cloneBefore: RepoSnapshot | undefined;
  let cloneComparison = "not taken";
  let markerSummary = "not checked";
  let plantedSecrets = "not planted";
  let cloneDeleted = "no clone was made";
  let folderDeleted = "no clone was made";
  const prPaths: string[] = [];

  // No HADES_LLM_*; GITHUB_TOKEN stays if set.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("HADES_LLM_")) env[k] = v;
  }
  const client = new Client({ name: "hades-judgment-check", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], env, stderr: "inherit" });

  try {
    // 1. The throwaway clone, with planted changes.
    execFileSync("git", ["clone", "--no-hardlinks", "--quiet", args.dayjs, cloneDir], {
      stdio: "inherit",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    cloneCreated = true;
    cloneRepoFolder = repoFolder(hadesHome, canonicalRoot(cloneDir));
    const picked = pickSourceFiles(git(cloneDir, ["ls-files"]).split("\n").filter(Boolean));
    if (picked === undefined) throw new Error("the clone has no two tracked source files to edit");
    const isIgnored = (file: string): boolean => {
      try {
        execFileSync("git", ["check-ignore", "--quiet", "--", file], {
          cwd: cloneDir,
          stdio: "ignore",
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
        return true;
      } catch {
        return false;
      }
    };
    // The marker must be visible to git, or the check proves nothing. The clone is throwaway.
    const untrackedSecret = [".env.judgment-check", "judgment-check.pem"].find((f) => !isIgnored(f));
    if (untrackedSecret === undefined) {
      throw new Error("both .env.judgment-check and judgment-check.pem are ignored by git; the secret-marker check would prove nothing");
    }
    const stagedSecret = ["judgment-check-staged.pem", ".env.judgment-check-staged"].find((f) => f !== untrackedSecret && !isIgnored(f));
    if (stagedSecret === undefined) {
      throw new Error("no staged Secret file is visible to git; the secret-marker check would prove nothing");
    }
    appendFileSync(path.join(cloneDir, picked[0]), "\n// judgment-check: unstaged edit\n");
    appendFileSync(path.join(cloneDir, picked[1]), "\n// judgment-check: staged edit\n");
    git(cloneDir, ["add", "--", picked[1]]);
    const newFile = path.join(path.dirname(picked[0]), "judgment-check-new.js");
    mkdirSync(path.dirname(path.join(cloneDir, newFile)), { recursive: true });
    writeFileSync(path.join(cloneDir, newFile), "export const judgmentCheck = 1;\n");
    writeFileSync(path.join(cloneDir, untrackedSecret), `API_KEY=${marker}\n`);
    writeFileSync(path.join(cloneDir, stagedSecret), `API_KEY=${marker}\n`);
    git(cloneDir, ["add", "--", stagedSecret]);
    const untrackedList = git(cloneDir, ["ls-files", "--others", "--exclude-standard"]).split("\n").map((s) => s.trim()).filter(Boolean);
    if (!untrackedList.includes(untrackedSecret)) {
      throw new Error(`untracked Secret file ${untrackedSecret} is not listed by git (ls-files --others --exclude-standard); the secret-marker check would prove nothing`);
    }
    const stagedList = git(cloneDir, ["diff", "--cached", "--name-only"]).split("\n").map((s) => s.trim()).filter(Boolean);
    if (!stagedList.includes(stagedSecret)) {
      throw new Error(`staged Secret file ${stagedSecret} is not listed by git (diff --cached --name-only); the secret-marker check would prove nothing`);
    }
    console.log(`\nClone: ${cloneDir}\nPlanted Secret files: untracked ${untrackedSecret}, staged ${stagedSecret}\nPlanted: edit ${picked[0]}, staged edit ${picked[1]}, untracked ${newFile}`);
    plantedSecrets = `untracked ${untrackedSecret}, staged ${stagedSecret}`;
    cloneBefore = takeSnapshot(cloneDir);

    await client.connect(transport);

    // The clone: uncommitted, every page, scripted Omens, report.
    const cloneJudged = await judgeAll(client, "clone uncommitted", cloneDir, { kind: "uncommitted" });
    if (cloneJudged === undefined || cloneJudged.error !== undefined || cloneJudged.pages.length === 0) {
      fail(`clone uncommitted: judge failed: ${cloneJudged?.error ?? "no result"}`);
    } else {
      const round = await omenRound(client, "clone uncommitted", cloneDir, cloneJudged.pages);
      rows.push(rowFrom("clone (planted changes)", "uncommitted", cloneJudged.pages, cloneJudged.ms, round));
    }
    const cloneAfter = takeSnapshot(cloneDir);
    const cmp = compareSnapshots(cloneBefore, cloneAfter);
    cloneComparison = cmp.differences.length === 0 ? `UNCHANGED${cmp.allowed.length > 0 ? ` (allowed: ${cmp.allowed.join("; ")})` : ""}` : `CHANGED: ${cmp.differences.join("; ")}`;
    if (cmp.differences.length > 0) fail(`the clone changed: ${cmp.differences.join("; ")}`);
    // The marker: no tool result, Stored brief, verdict or cache row may hold it (before deletion).
    const hits = findMarker(marker, allResults, [cloneRepoFolder]);
    markerSummary = hits.length === 0 ? `not found in ${allResults.length} results or in ${cloneRepoFolder}` : `FOUND: ${hits.join("; ")}`;
    if (hits.length > 0) fail(`the marker was found: ${hits.join("; ")}`);

    // 2. dayjs itself, read only.
    const range = await judgeAll(client, "dayjs range", args.dayjs, { kind: "range", from: args.range.from, to: args.range.to });
    if (range === undefined || range.error !== undefined || range.pages.length === 0) {
      fail(`dayjs range: judge failed: ${range?.error ?? "no result"}`);
    } else {
      const round = await omenRound(client, "dayjs range", args.dayjs, range.pages);
      rows.push(rowFrom(`dayjs ${args.range.from}..${args.range.to}`, "range", range.pages, range.ms, round));
    }

    if (args.pr === undefined) {
      prPaths.push("local: not run (no --pr given)");
    } else {
      const local = await judgeAll(client, `dayjs pr #${args.pr}`, args.dayjs, { kind: "pr", number: args.pr });
      if (local === undefined || local.error !== undefined || local.pages.length === 0) {
        const message = local?.error ?? "no result";
        if (RATE_LIMIT.test(message)) prPaths.push(`local: pr #${args.pr} rate limited (recorded, not a failure)`);
        else fail(`dayjs pr #${args.pr}: judge failed: ${message}`);
      } else {
        const source = String(local.pages[0]!["diffSource"]);
        const head = ((local.pages[0]!["pr"] as { head?: { sha?: string } } | undefined)?.head?.sha) ?? "";
        let headLocal = false;
        try {
          execFileSync("git", ["cat-file", "-e", `${head}^{commit}`], { cwd: args.dayjs, stdio: "ignore" });
          headLocal = head !== "";
        } catch {
          headLocal = false;
        }
        if (source !== "local" || !headLocal) {
          fail(`dayjs pr #${args.pr}: expected the local diff path (head ${head || "unknown"} local: ${headLocal}, diffSource: ${source}); pick a merged pull request whose head commit is in ${args.dayjs}`);
        }
        prPaths.push(`${source}: pr #${args.pr}`);
        const round = await omenRound(client, `dayjs pr #${args.pr}`, args.dayjs, local.pages);
        rows.push(rowFrom(`dayjs pr #${args.pr}`, "pr", local.pages, local.ms, round));
      }
    }

    if (args.prHost === undefined) {
      prPaths.push("host: not run (no --pr-host given)");
    } else if (!tokenUsed && sawRateLimit) {
      prPaths.push(`host skipped: no GITHUB_TOKEN and a rate limit was already seen (pr #${args.prHost})`);
    } else {
      const host = await judgeAll(client, `dayjs pr #${args.prHost} (host)`, args.dayjs, { kind: "pr", number: args.prHost });
      if (host === undefined || host.error !== undefined || host.pages.length === 0) {
        const message = host?.error ?? "no result";
        if (RATE_LIMIT.test(message)) prPaths.push(`host skipped: pr #${args.prHost} rate limited (recorded, not a failure)`);
        else fail(`dayjs pr #${args.prHost}: judge failed: ${message}`);
      } else {
        const source = String(host.pages[0]!["diffSource"]);
        if (source !== "host") fail(`dayjs pr #${args.prHost}: expected the host diff path, got diffSource ${source}; pick a pull request whose head commit is not in ${args.dayjs}`);
        prPaths.push(`${source}: pr #${args.prHost}`);
        const round = await omenRound(client, `dayjs pr #${args.prHost} (host)`, args.dayjs, host.pages);
        rows.push(rowFrom(`dayjs pr #${args.prHost}`, "pr (host)", host.pages, host.ms, round));
      }
    }
  } catch (error) {
    fail(`the check stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    // Never leave an orphan server: close politely (bounded), then kill its process tree.
    const pid = transport.pid;
    await Promise.race([client.close().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
    if (pid !== null) killTree(pid);
    await new Promise((r) => setTimeout(r, 2000));
    // The clone and its Repo folder under Hades home, even after a failure.
    if (cloneCreated) {
      if (path.dirname(cloneDir) === os.tmpdir() && path.basename(cloneDir).startsWith("hades-judgment-check-")) {
        rmSync(cloneDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        cloneDeleted = existsSync(cloneDir) ? `NOT DELETED: ${cloneDir}` : `yes (${cloneDir})`;
      } else {
        cloneDeleted = "refused: unexpected clone path";
      }
      if (cloneRepoFolder !== undefined && path.dirname(cloneRepoFolder) === hadesHome) {
        rmSync(cloneRepoFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        folderDeleted = existsSync(cloneRepoFolder) ? `NOT DELETED: ${cloneRepoFolder}` : `yes (${cloneRepoFolder})`;
      } else {
        folderDeleted = "refused: unexpected Repo folder path";
      }
      if (cloneDeleted.startsWith("NOT") || cloneDeleted.startsWith("refused")) fail(`clone folder: ${cloneDeleted}`);
      if (folderDeleted.startsWith("NOT") || folderDeleted.startsWith("refused")) fail(`clone Repo folder: ${folderDeleted}`);
    }
  }

  // 3. dayjs must be exactly as it was.
  const dayjsEnd = takeSnapshot(args.dayjs);
  const dayjsCmp = compareSnapshots(dayjsStart, dayjsEnd);
  const dayjsLine = dayjsCmp.differences.length === 0
    ? `UNCHANGED${dayjsCmp.allowed.length > 0 ? ` (allowed: ${dayjsCmp.allowed.join("; ")})` : ""}`
    : `CHANGED: ${dayjsCmp.differences.join("; ")}`;
  if (dayjsCmp.differences.length > 0) fail(`${args.dayjs} changed: ${dayjsCmp.differences.join("; ")}`);

  console.log("\n=== Summary (for .kiro/specs/judgment/real-repo-check.md)");
  console.log(`dayjs HEAD: ${dayjsStart.head}`);
  console.log(`GITHUB_TOKEN used: ${tokenUsed ? "yes" : "no"}`);
  console.log(`Pull request paths: ${prPaths.join(" | ") || "none"}`);
  console.log("\nJudgments:");
  for (const r of rows) {
    const rejected = Object.entries(r.rejectedByCode).map(([c, n]) => `${c} ${n}`).join(", ") || "none";
    console.log(
      `- ${r.name} [${r.target}] diffSource ${r.diffSource}: ${r.files} files, ${r.pages} pages, ${r.historyFiles} files with history, host requests: not reported by judge, accepted ${r.accepted}, rejected by code: ${rejected}, ${(r.durationMs / 1000).toFixed(1)}s${r.notes.length > 0 ? `, notes: ${r.notes.join("; ")}` : ""}`,
    );
  }
  console.log("\nTool calls:");
  for (const row of toolRows) console.log(`- ${row}`);
  console.log(`\nWarnings (${warnings.size}):`);
  for (const w of warnings) console.log(`- ${w}`);
  console.log("\nComparisons:");
  console.log(`- clone before/after judge (HEAD, status, index hash and mtime, .git listing, worktree list): ${cloneComparison}`);
  console.log(`- ${args.dayjs} start/end: ${dayjsLine}`);
  console.log(`- planted Secret files: ${plantedSecrets}`);
  console.log(`- marker from Secret files: ${markerSummary}`);
  console.log(`- clone deleted: ${cloneDeleted}`);
  console.log(`- clone Repo folder under Hades home deleted: ${folderDeleted}`);
  console.log("- GitHub Enterprise: covered by recorded-fixture tests only; this check does not exercise it.");
  console.log(`\nfailures: ${failures}`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
