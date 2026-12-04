// Real-repo check for Cerberus (spec: archive-cerberus, task 14.2, requirements 24.2, 24.3).
//
//   npm run cerberus-check -- post <repo> <number>
//   npm run cerberus-check -- stale <repo> <number> <judgmentId>
//
// Phase `post` runs on a pull request the user owns on github.com (not dayjs),
// with `HADES_GITHUB_WRITE_TOKEN` set: it calls `judge` on the pull request,
// `submit_omens` with scripted Omens (one per severity, one `side: "base"`,
// one multi-line, one wider range that lands in the body when the diff
// allows), `cerberus_preview`, `cerberus_post`, `cerberus_preview` again
// (expecting `empty`) and `cerberus_post` with the old `previewId`
// (expecting a refusal). Phase `stale` takes the `judgmentId` from the post
// phase and calls `cerberus_preview` with it after a new commit was pushed,
// expecting the staleness refusal; it does NOT call `judge` again (a fresh
// Judgment would have no verdict). The script prints
// which token variable was used, never its value, and records a rate limit
// without failing it. Back up ~/.hades first: this script saves briefs and
// verdicts there, and it posts a real review.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { defaultHadesHome } from "../packages/engine/src/home/layout.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "mcp-server", "dist", "index.js");
const TIMEOUT = 15 * 60 * 1000;

type Structured = Record<string, unknown>;

let failures = 0;
const problems: string[] = [];
let rateLimited = false;
const toolRows: string[] = [];

function fail(message: string): void {
  failures += 1;
  problems.push(message);
  console.log(`FAIL: ${message}`);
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
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("HADES_LLM_")) env[k] = v;
  }
  return env;
}

function tokenVariable(env: NodeJS.ProcessEnv): string {
  return env["HADES_GITHUB_API_URL"] ? "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN" : "HADES_GITHUB_WRITE_TOKEN";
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
    const ms = ((Date.now() - t0) / 1000).toFixed(1);
    toolRows.push(`${label} | ${name} | ${ms}s | ${result.isError ? "isError" : "ok"}`);
    console.log(`\n=== ${label} (${name}) ${ms}s${result.isError ? " [isError]" : ""}\n${text}`);
    if (/rate limit/i.test(text)) {
      rateLimited = true;
      console.log("(rate limit recorded; the check continues)");
    }
    return { isError: result.isError === true, text, data: result.structuredContent };
  } catch (error) {
    const text = `threw: ${error instanceof Error ? error.message : String(error)}`;
    toolRows.push(`${label} | ${name} | threw`);
    console.log(`\n=== ${label} (${name}) [threw]\n${text}`);
    return { isError: true, text, data: undefined };
  }
}

interface ShownLine {
  file: string;
  line: number;
  kind: "added" | "deleted";
  text: string;
}

async function judgeAll(
  client: Client,
  repo: string,
  number: number,
): Promise<{ pages: Structured[]; judgmentId: string }> {
  const pages: Structured[] = [];
  const first = await call(client, "judge page 1", "judge", { repo, target: { kind: "pr", number } });
  if (first.isError || first.data === undefined) throw new Error(`judge failed: ${first.text}`);
  pages.push(first.data);
  let next = first.data["nextPage"] as Record<string, unknown> | null | undefined;
  while (next !== null && next !== undefined) {
    const more = await call(client, `judge page ${String(next["page"])}`, "judge", next);
    if (more.isError || more.data === undefined) throw new Error(`judge page failed: ${more.text}`);
    pages.push(more.data);
    next = more.data["nextPage"] as Record<string, unknown> | null | undefined;
  }
  return { pages, judgmentId: String(pages[0]!["judgmentId"]) };
}

function collectLines(pages: Structured[]): ShownLine[] {
  const out: ShownLine[] = [];
  for (const page of pages) {
    for (const file of ((page["files"] as Structured[] | undefined) ?? []) as {
      path: string;
      hunks?: { lines?: { kind: string; text: string; base?: number; new?: number }[] }[];
    }[]) {
      for (const hunk of file.hunks ?? []) {
        for (const line of hunk.lines ?? []) {
          if (line.text.trim() === "" || line.text.length > 500) continue;
          if (line.kind === "added" && typeof line.new === "number") {
            out.push({ file: file.path, line: line.new, kind: "added", text: line.text });
          } else if (line.kind === "deleted" && typeof line.base === "number") {
            out.push({ file: file.path, line: line.base, kind: "deleted", text: line.text });
          }
        }
      }
    }
  }
  return out;
}

async function postPhase(client: Client, repo: string, number: number): Promise<void> {
  const { pages, judgmentId } = await judgeAll(client, repo, number);
  const shown = collectLines(pages);
  const added = shown.filter((l) => l.kind === "added");
  const deleted = shown.filter((l) => l.kind === "deleted");
  if (added.length === 0 && deleted.length === 0) {
    fail("the Judgment shows no added or deleted line, so no scripted Omen could be built");
    return;
  }
  const onBase = added.length === 0;
  const pool = onBase ? deleted : added;
  const at = (i: number): ShownLine => pool[i % pool.length]!;
  const base = "Scripted check Omen from cerberus-check.";
  const omens: Record<string, unknown>[] = (["critical", "warning", "nitpick"] as const).map((severity, i) => {
    const l = at(i);
    return {
      file: l.file,
      ...(onBase ? { side: "base" } : {}),
      lines: [l.line, l.line],
      severity,
      title: `Scripted ${severity} check`,
      explanation: base,
      quote: l.text,
    };
  });
  const del = deleted[0];
  if (del !== undefined) {
    omens.push({
      file: del.file,
      side: "base",
      lines: [del.line, del.line],
      severity: "nitpick",
      title: "Scripted base-side check",
      explanation: base,
      quote: del.text,
    });
  } else {
    console.log("Note: no deleted line is shown, so no side base Omen was built.");
  }
  const multi = at(0);
  omens.push({
    file: multi.file,
    ...(onBase ? { side: "base" } : {}),
    lines: [multi.line, multi.line + 1],
    severity: "warning",
    title: "Scripted multi-line check",
    explanation: base,
  });
  const wide = at(at.length > 1 ? 1 : 0);
  omens.push({
    file: wide.file,
    ...(onBase ? { side: "base" } : {}),
    lines: [wide.line, wide.line + 8],
    severity: "nitpick",
    title: "Scripted wide-range check (body when outside one GitHub hunk)",
    explanation: base,
  });

  const sent = await call(client, "submit_omens", "submit_omens", {
    judgmentId,
    omens,
    summary: "Scripted walkthrough from cerberus-check.",
  });
  if (sent.isError) {
    fail(`submit_omens failed: ${sent.text}`);
    return;
  }

  const preview = await call(client, "cerberus_preview", "cerberus_preview", { judgmentId });
  if (preview.isError || preview.data === undefined) {
    fail(`cerberus_preview failed: ${preview.text}`);
    return;
  }
  if ((preview.data["empty"] as boolean) === true) {
    console.log("cerberus_preview returned empty: every scripted Omen may already be posted.");
    return;
  }
  const previewId = preview.data["previewId"] as string;
  const comments = ((preview.data["review"] as Structured | undefined)?.["comments"] as unknown[] | undefined) ?? [];
  const bodyOmens = (preview.data["bodyOmens"] as unknown[] | undefined) ?? [];
  console.log(`Preview: ${comments.length} inline, ${bodyOmens.length} in the body.`);
  console.log(`Judgment for the stale phase: ${judgmentId} (run: npm run cerberus-check -- stale <repo> <number> ${judgmentId})`);

  const posted = await call(client, "cerberus_post", "cerberus_post", { judgmentId, previewId, confirm: true });
  if (posted.isError) {
    fail(`cerberus_post failed: ${posted.text}`);
    return;
  }
  console.log(`Posted: ${JSON.stringify((posted.data as Structured | undefined) ?? {})}`);

  const again = await call(client, "cerberus_preview again", "cerberus_preview", { judgmentId });
  if (!again.isError && (again.data?.["empty"] as boolean) !== true) {
    fail("cerberus_preview after the post should return empty");
  } else {
    console.log("cerberus_preview after the post returned empty as expected.");
  }
  const reused = await call(client, "cerberus_post with the old previewId", "cerberus_post", {
    judgmentId,
    previewId,
    confirm: true,
  });
  if (!reused.isError) {
    fail("cerberus_post with the old previewId should be refused");
  } else {
    console.log("cerberus_post with the old previewId was refused as expected.");
  }
}

async function stalePhase(client: Client, repo: string, number: number, judgmentId: string): Promise<void> {
  void repo;
  void number;
  const preview = await call(client, "cerberus_preview (stale)", "cerberus_preview", { judgmentId });
  if (!preview.isError) {
    fail("cerberus_preview should refuse a pull request with new commits since the Judgment");
  } else if (!/new commits/i.test(preview.text)) {
    fail(`cerberus_preview refused, but not with the staleness message: ${preview.text}`);
  } else {
    console.log("cerberus_preview refused with the staleness message as expected.");
  }
}

async function main(): Promise<void> {
  const [phase, repo, numberRaw, judgmentIdRaw] = process.argv.slice(2);
  if ((phase !== "post" && phase !== "stale") || !repo || !numberRaw || (phase === "stale" && !judgmentIdRaw)) {
    throw new Error("usage: npm run cerberus-check -- post <repo> <number> | stale <repo> <number> <judgmentId>");
  }
  const number = Number(numberRaw);
  if (!Number.isInteger(number) || number < 1) throw new Error("<number> must be a positive integer");
  if (!existsSync(serverEntry)) throw new Error("The server is not built. Run `npm run build` first.");
  const hadesHome = defaultHadesHome();
  console.log(`Hades home: ${hadesHome} (back it up before running this check)`);
  const env = envWithoutLlm();
  console.log(`Token variable: ${tokenVariable(env)} (value never printed)`);
  const client = new Client({ name: "hades-cerberus-check", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], env, stderr: "inherit" });
  try {
    await client.connect(transport);
    if (phase === "post") await postPhase(client, repo, number);
    else await stalePhase(client, repo, number, judgmentIdRaw as string);
  } catch (error) {
    fail(`the check stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    const pid = transport.pid;
    await Promise.race([client.close().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
    if (pid !== null) killTree(pid);
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log("\nTool calls:");
  for (const row of toolRows) console.log(`- ${row}`);
  if (rateLimited) console.log("- a rate limit was recorded (this does not fail the check)");
  console.log(`\nfailures: ${failures}`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
