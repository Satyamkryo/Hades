// Real-repo check for Warding (spec: warding, task 17.1, requirement 25).
//
//   npm run build
//   npm run ward-check -- [--range <from>..<to>] [--dayjs <path>]
//
// Starts the built MCP server over stdio with HADES_LLM_* removed and calls
// judge, ward, submit_omens, judgment_report and ward_report on E:\demo\dayjs
// (read only), runs one download pass with an empty HADES_EXTERNAL_TOOLS_DIR,
// then repeats the planted-secret part on a throwaway --no-hardlinks clone.
// E:\demo\dayjs and the clone are snapshotted before and after; any difference
// fails the check (one allowance: the mtime of the shared index file the index
// points to). Back up ~/.hades first: this script writes Stored briefs,
// verdicts and Warding reports there.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonicalRoot } from "../packages/engine/src/cache/repo-id.js";
import { defaultHadesHome, repoFolder } from "../packages/engine/src/home/layout.js";
import { compareSnapshots, findMarker, takeSnapshot, type RepoSnapshot } from "./judgment-check-lib.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(root, "packages", "mcp-server", "dist", "index.js");
const TIMEOUT = 15 * 60 * 1000;

type Structured = Record<string, unknown>;
interface CallOutcome {
  isError: boolean;
  text: string;
  data: Structured | undefined;
}

let failures = 0;
const problems: string[] = [];
const warnings = new Set<string>();
const allResults: { label: string; text: string }[] = [];
const toolRows: string[] = [];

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

function parseRange(value: string | undefined): { from: string; to: string } {
  const parts = (value ?? "HEAD~5..HEAD").split("..");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") throw new Error("--range needs <from>..<to>");
  const [from, to] = parts as [string, string];
  if (from.startsWith("-") || to.startsWith("-") || /[\u0000-\u001f\u007f\s]/.test(from + to)) {
    throw new Error(`--range: "${value}" is not a usable range`);
  }
  return { from, to };
}

function parseWardArgs(argv: readonly string[]): { range: { from: string; to: string }; dayjs: string } {
  const out = { range: { from: "HEAD~5", to: "HEAD" }, dayjs: "E:\\demo\\dayjs" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--range") out.range = parseRange(value);
    else if (flag === "--dayjs") {
      if (value === undefined || value === "") throw new Error("--dayjs needs a path");
      out.dayjs = value;
    } else throw new Error(`unknown argument: ${String(flag)}`);
    i += 1;
  }
  return out;
}

/** PATH entries that do not hold a scanner program, so the download pass starts with none. */
function stripScannerDirs(pathEnv: string): string {
  const sep = process.platform === "win32" ? ";" : ":";
  const names = process.platform === "win32"
    ? ["opengrep.exe", "gitleaks.exe", "osv-scanner.exe"]
    : ["opengrep", "gitleaks", "osv-scanner"];
  return pathEnv
    .split(sep)
    .filter((dir) => dir !== "" && !names.some((n) => existsSync(path.join(dir, n))))
    .join(sep);
}

function envWithoutLlm(extra: NodeJS.ProcessEnv = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("HADES_LLM_")) env[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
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
  for (const w of (data?.["warnings"] as string[] | undefined) ?? []) warnings.add(w);
  toolRows.push(`${label} | ${name} | ${(ms / 1000).toFixed(1)}s | ${isError ? "isError" : "ok"}`);
  console.log(`\n=== ${label} (${name}) ${(ms / 1000).toFixed(1)}s${isError ? " [isError]" : ""}\n${text}`);
  return { isError, text, data };
}

async function judgeAll(
  client: Client,
  label: string,
  repo: string,
  target: Record<string, unknown>,
): Promise<{ pages: Structured[]; ms: number; error?: string }> {
  const t0 = Date.now();
  const first = await call(client, `${label} page 1`, "judge", { repo, target });
  if (first.isError || first.data === undefined) return { pages: [], ms: Date.now() - t0, error: first.text };
  const pages: Structured[] = [first.data];
  let next = first.data["nextPage"] as Record<string, unknown> | null | undefined;
  while (next !== null && next !== undefined) {
    const more = await call(client, `${label} page ${String(next["page"])}`, "judge", next);
    if (more.isError || more.data === undefined) return { pages, ms: Date.now() - t0, error: more.text };
    pages.push(more.data);
    next = more.data["nextPage"] as Record<string, unknown> | null | undefined;
  }
  return { pages, ms: Date.now() - t0 };
}

async function wardAll(
  client: Client,
  label: string,
  input: Record<string, unknown>,
): Promise<{ pages: Structured[]; ms: number; error?: string }> {
  const t0 = Date.now();
  const first = await call(client, `${label} page 1`, "ward", input);
  if (first.isError || first.data === undefined) return { pages: [], ms: Date.now() - t0, error: first.text };
  const pages: Structured[] = [first.data];
  let next = first.data["nextPage"] as Record<string, unknown> | null | undefined;
  while (next !== null && next !== undefined) {
    const tool = String((next as { tool?: unknown }).tool ?? "ward");
    const args = (next as { input?: unknown }).input;
    const more = await call(client, `${label} page ${String(((args ?? {}) as { page?: unknown }).page)}`, tool, (args ?? {}) as Record<string, unknown>);
    if (more.isError || more.data === undefined) return { pages, ms: Date.now() - t0, error: more.text };
    pages.push(more.data);
    next = more.data["nextPage"] as Record<string, unknown> | null | undefined;
  }
  return { pages, ms: Date.now() - t0 };
}

interface WardSummary {
  scanners: { scanner: string; status: string; version?: string; source?: string; durationMs: number; findings: number }[];
  osvMode: string;
  findings: { id: string; scanner: string; ruleId: string; file: string; lines: unknown; inDiff?: boolean; secretFile?: boolean; snippet?: string }[];
  warnings: string[];
  pending: string[];
}

function summarizeWard(pages: Structured[]): WardSummary {
  const first = pages[0] ?? {};
  const scanners = ((first["scanners"] as WardSummary["scanners"]) ?? []).map((s) => ({ ...s }));
  const findings = pages.flatMap((p) => ((p["findings"] as WardSummary["findings"]) ?? []));
  const warnings = pages.flatMap((p) => ((p["warnings"] as string[]) ?? []));
  return {
    scanners,
    osvMode: String(first["osvMode"] ?? "unknown"),
    findings,
    warnings,
    pending: (first["pending"] as string[] | undefined) ?? [],
  };
}

function randomNpmToken(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let tail = "";
  while (tail.length < 36) tail += chars[randomBytes(1)[0]! % chars.length];
  return `npm_${tail}`;
}

async function main(): Promise<void> {
  const args = parseWardArgs(process.argv.slice(2));
  if (!existsSync(serverEntry)) throw new Error("The server is not built. Run `npm run build` first.");
  if (!existsSync(path.join(args.dayjs, ".git"))) throw new Error(`Not a git checkout: ${args.dayjs}`);
  const hadesHome = defaultHadesHome();
  console.log(`Hades home: ${hadesHome} (back it up before running this check)`);
  console.log(`dayjs: ${args.dayjs}; range: ${args.range.from}..${args.range.to}`);

  const dayjsStart: RepoSnapshot = takeSnapshot(args.dayjs);
  const env = envWithoutLlm();
  const client = new Client({ name: "hades-ward-check", version: "0.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], env, stderr: "inherit" });

  const wardRows: string[] = [];
  let judgmentId = "";
  let omenAccepted = 0;
  let omenRejected: Record<string, number> = {};
  let omenNotes: string[] = [];
  let wholeRepo: WardSummary | undefined;
  let wholeRepoPages = 0;
  let downloadSummary = "not run";
  let plantedSummary = "not run";
  let gitleaksNote = "unknown";
  let cloneDeleted = "no clone was made";
  let folderDeleted = "no clone was made";

  const cloneDir = path.join(os.tmpdir(), `hades-ward-check-${randomBytes(4).toString("hex")}`);
  let cloneCreated = false;
  let cloneRepoFolder: string | undefined;

  try {
    await client.connect(transport);

    // 1. Warding on a Judgment: range judge, ward with the judgmentId, scripted omens, report.
    const judged = await judgeAll(client, "dayjs range", args.dayjs, {
      kind: "range",
      from: args.range.from,
      to: args.range.to,
    });
    if (judged.error !== undefined || judged.pages.length === 0) {
      fail(`dayjs range: judge failed: ${judged.error ?? "no result"}`);
    } else {
      judgmentId = String(judged.pages[0]!["judgmentId"]);
      const warded = await wardAll(client, "dayjs range ward", { repo: args.dayjs, judgmentId });
      if (warded.error !== undefined || warded.pages.length === 0) {
        fail(`dayjs range: ward failed: ${warded.error ?? "no result"}`);
      } else {
        const summary = summarizeWard(warded.pages);
        const byScanner = summary.scanners.map((s) => `${s.scanner}=${s.status}`).join(", ");
        wardRows.push(`judgment ward: ${warded.pages.length} pages, ${summary.findings.length} findings (${byScanner}), OSV mode ${summary.osvMode}`);
        const inDiff = summary.findings.find((f) => f.inDiff === true);
        const omens: Record<string, unknown>[] = [];
        if (inDiff !== undefined && typeof inDiff.lines === "object" && inDiff.lines !== null) {
          const lines = inDiff.lines as [number, number];
          omens.push({
            file: inDiff.file,
            lines: [lines[0], lines[0]],
            severity: "warning",
            title: "Ward-check: scanner finding to verify",
            explanation: "Scripted Omen citing an inDiff scanner finding from the ward-check run.",
            evidence: [{ kind: "finding", id: inDiff.id }],
          });
        } else {
          omenNotes.push("no inDiff finding");
        }
        omens.push({
          file: "package.json",
          lines: [1, 1],
          severity: "nitpick",
          title: "Ward-check: unknown finding",
          explanation: "Scripted Omen citing a finding id that does not exist.",
          evidence: [{ kind: "finding", id: "f9999" }],
        });
        const sent = await call(client, "dayjs range submit_omens", "submit_omens", { judgmentId, omens });
        if (sent.isError || sent.data === undefined) {
          fail(`dayjs range: submit_omens failed: ${sent.text}`);
        } else {
          const data = sent.data as unknown as { accepted: { index: number }[]; rejected: { index: number; code: string }[] };
          omenAccepted = data.accepted.length;
          const counts: Record<string, number> = {};
          for (const r of data.rejected) counts[r.code] = (counts[r.code] ?? 0) + 1;
          omenRejected = counts;
          if (inDiff !== undefined && !data.accepted.some((a) => (omens[a.index] as { evidence: { id: string }[] } | undefined)?.evidence?.[0]?.id === inDiff.id)) {
            omenNotes.push("the inDiff finding Omen was not accepted");
          }
          if (!Object.keys(counts).includes("unknown-evidence")) omenNotes.push("expected one unknown-evidence rejection");
        }
        const report = await call(client, "dayjs range judgment_report", "judgment_report", { repo: args.dayjs });
        if (report.isError) fail(`dayjs range: judgment_report failed: ${report.text}`);
      }
    }

    // 2. Download pass: a second server with an empty tools folder, no scanner on PATH,
    // and HADES_AUTO_INSTALL=1 (downloads are opt-in).
    const toolsDir = path.join(os.tmpdir(), `hades-ward-check-tools-${randomBytes(4).toString("hex")}`);
    mkdirSync(toolsDir, { recursive: true });
    const downloadEnv = envWithoutLlm({
      HADES_EXTERNAL_TOOLS_DIR: toolsDir,
      HADES_AUTO_INSTALL: "1",
      HADES_OPENGREP_PATH: undefined,
      HADES_GITLEAKS_PATH: undefined,
      HADES_OSV_SCANNER_PATH: undefined,
      PATH: stripScannerDirs(process.env["PATH"] ?? ""),
    });
    // Deleting a key above removes it from the child env.
    for (const k of ["HADES_OPENGREP_PATH", "HADES_GITLEAKS_PATH", "HADES_OSV_SCANNER_PATH"] as const) delete downloadEnv[k];
    const dlClient = new Client({ name: "hades-ward-check-download", version: "0.0.0" });
    const dlTransport = new StdioClientTransport({ command: process.execPath, args: [serverEntry], env: downloadEnv, stderr: "inherit" });
    try {
      await dlClient.connect(dlTransport);
      const t0 = Date.now();
      let calls = 0;
      let last: WardSummary | undefined;
      let outcome = "unknown";
      for (let i = 0; i < 30; i++) {
        calls += 1;
        const one = await call(dlClient, `download pass ward (${calls})`, "ward", { repo: args.dayjs });
        if (one.isError || one.data === undefined) {
          outcome = `call ${calls} failed: ${one.text.slice(0, 200)}`;
          break;
        }
        const pages = [one.data];
        last = summarizeWard(pages);
        if (last.pending.length === 0) {
          outcome = `ready after ${calls} call(s)`;
          break;
        }
        outcome = `still downloading after ${calls} call(s): ${last.pending.join(", ")}`;
        await new Promise((r) => setTimeout(r, 60_000));
      }
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const sizes = (last?.scanners ?? []).map((s) => `${s.scanner}=${s.status}`).join(", ");
      downloadSummary = `${outcome}; ${secs}s; ${calls} call(s); ${sizes}; tools folder deleted below`;
    } finally {
      const pid = dlTransport.pid;
      await Promise.race([dlClient.close().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
      if (pid !== null) killTree(pid);
      await new Promise((r) => setTimeout(r, 2000));
      rmSync(toolsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (existsSync(toolsDir)) fail(`tools folder was not deleted: ${toolsDir}`);
      else downloadSummary += "; tools folder deleted: yes";
    }

    // 3. Whole-repo ward on the first server (the user's install, else the real tools folder).
    const whole = await wardAll(client, "dayjs whole-repo ward", { repo: args.dayjs });
    if (whole.error !== undefined || whole.pages.length === 0) {
      fail(`dayjs whole-repo: ward failed: ${whole.error ?? "no result"}`);
    } else {
      wholeRepo = summarizeWard(whole.pages);
      wholeRepoPages = whole.pages.length;
      const byScanner = wholeRepo.scanners.map((s) => `${s.scanner}=${s.status}${s.version ? ` ${s.version}` : ""}${s.source ? ` (${s.source})` : ""}`).join(", ");
      wardRows.push(`whole-repo ward: ${whole.pages.length} pages, ${wholeRepo.findings.length} findings (${byScanner}), OSV mode ${wholeRepo.osvMode}`);
      const report = await call(client, "dayjs ward_report", "ward_report", { repo: args.dayjs });
      if (report.isError) fail(`dayjs whole-repo: ward_report failed: ${report.text}`);
    }

    // 4. Throwaway clone with two planted fake npm tokens.
    execFileSync("git", ["clone", "--no-hardlinks", "--quiet", args.dayjs, cloneDir], {
      stdio: "inherit",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    cloneCreated = true;
    cloneRepoFolder = repoFolder(hadesHome, canonicalRoot(cloneDir));
    const plantedSource = randomNpmToken();
    const plantedSecret = randomNpmToken();
    mkdirSync(path.join(cloneDir, "src"), { recursive: true });
    writeFileSync(path.join(cloneDir, "src", "ward-check-planted.js"), `export const planted = "${plantedSource}";\neval(planted);\n`);
    writeFileSync(path.join(cloneDir, ".env.ward-check"), `WARD_CHECK_TOKEN=${plantedSecret}\n`);
    const cloneJudged = await judgeAll(client, "clone uncommitted", cloneDir, { kind: "uncommitted" });
    if (cloneJudged.error !== undefined || cloneJudged.pages.length === 0) {
      fail(`clone uncommitted: judge failed: ${cloneJudged.error ?? "no result"}`);
    } else {
      const cloneJudgmentId = String(cloneJudged.pages[0]!["judgmentId"]);
      const cloneWarded = await wardAll(client, "clone uncommitted ward", { repo: cloneDir, judgmentId: cloneJudgmentId });
      if (cloneWarded.error !== undefined || cloneWarded.pages.length === 0) {
        fail(`clone uncommitted: ward failed: ${cloneWarded.error ?? "no result"}`);
      } else {
        const summary = summarizeWard(cloneWarded.pages);
        const gitleaks = summary.scanners.find((s) => s.scanner === "gitleaks");
        if (gitleaks === undefined || (gitleaks.status !== "ran" && gitleaks.status !== "downloading")) {
          gitleaksNote = `gitleaks status: ${gitleaks?.status ?? "missing"}`;
        } else if (gitleaks.status === "downloading") {
          gitleaksNote = "gitleaks is downloading; planted-secret part recorded as not run";
        } else {
          const onSource = summary.findings.filter((f) => f.file === "src/ward-check-planted.js");
          const onSecret = summary.findings.filter((f) => f.file === ".env.ward-check");
          const sourceOk = onSource.some((f) => f.scanner === "gitleaks" && f.secretFile !== true && f.snippet === undefined);
          const secretOk = onSecret.some((f) => f.scanner === "gitleaks" && f.secretFile === true && f.snippet === undefined);
          gitleaksNote = `source findings: ${onSource.length} (no snippet ok: ${sourceOk ? "yes" : "no"}), secret-file findings: ${onSecret.length} (no snippet ok: ${secretOk ? "yes" : "no"})`;
          if (!sourceOk || !secretOk) fail(`clone: gitleaks did not report both planted files as expected (${gitleaksNote})`);
          const hits = findMarker(plantedSource, allResults, cloneRepoFolder !== undefined ? [cloneRepoFolder] : [])
            .concat(findMarker(plantedSecret, allResults, cloneRepoFolder !== undefined ? [cloneRepoFolder] : []));
          plantedSummary = hits.length === 0 ? "neither planted value found in results or stored files" : `FOUND: ${hits.join("; ")}`;
          if (hits.length > 0) fail(`planted values leaked: ${hits.join("; ")}`);
          else plantedSummary = `neither planted value found in ${allResults.length} results or in ${cloneRepoFolder}; ${gitleaksNote}`;
        }
      }
    }
    git(cloneDir, ["add", "--", "src/ward-check-planted.js"]);
    git(cloneDir, ["-c", "user.name=ward-check", "-c", "user.email=ward-check@example.test", "commit", "--quiet", "-m", "ward-check: plant a source file"]);
    const afterCommit = await wardAll(client, "clone whole-repo ward", { repo: cloneDir });
    if (afterCommit.error !== undefined) fail(`clone whole-repo: ward failed: ${afterCommit.error}`);
    // The whole-repo Warding saved a report and returned pages: search them too.
    const afterHits = findMarker(plantedSource, allResults, cloneRepoFolder !== undefined ? [cloneRepoFolder] : [])
      .concat(findMarker(plantedSecret, allResults, cloneRepoFolder !== undefined ? [cloneRepoFolder] : []));
    const afterNote = afterHits.length === 0 ? "after commit: neither found" : `after commit: FOUND: ${afterHits.join("; ")}`;
    plantedSummary = `${plantedSummary}; ${afterNote}`;
    if (afterHits.length > 0) fail(`planted values leaked after commit: ${afterHits.join("; ")}`);
  } catch (error) {
    fail(`the check stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    const pid = transport.pid;
    await Promise.race([client.close().catch(() => undefined), new Promise((r) => setTimeout(r, 10_000))]);
    if (pid !== null) killTree(pid);
    await new Promise((r) => setTimeout(r, 2000));
    if (cloneCreated) {
      if (path.dirname(cloneDir) === os.tmpdir() && path.basename(cloneDir).startsWith("hades-ward-check-")) {
        rmSync(cloneDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        cloneDeleted = existsSync(cloneDir) ? `NOT DELETED: ${cloneDir}` : `yes (${cloneDir})`;
      } else {
        cloneDeleted = "refused: unexpected clone path";
      }
      if (cloneRepoFolder !== undefined && cloneRepoFolder.startsWith(hadesHome)) {
        rmSync(cloneRepoFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        folderDeleted = existsSync(cloneRepoFolder) ? `NOT DELETED: ${cloneRepoFolder}` : `yes (${cloneRepoFolder})`;
      } else if (cloneRepoFolder !== undefined) {
        folderDeleted = "refused: unexpected Repo folder path";
      }
      if (cloneDeleted.startsWith("NOT") || cloneDeleted.startsWith("refused")) fail(`clone folder: ${cloneDeleted}`);
      if (folderDeleted.startsWith("NOT") || folderDeleted.startsWith("refused")) fail(`clone Repo folder: ${folderDeleted}`);
    }
  }

  const dayjsEnd = takeSnapshot(args.dayjs);
  const dayjsCmp = compareSnapshots(dayjsStart, dayjsEnd);
  const dayjsLine = dayjsCmp.differences.length === 0
    ? `UNCHANGED${dayjsCmp.allowed.length > 0 ? ` (allowed: ${dayjsCmp.allowed.join("; ")})` : ""}`
    : `CHANGED: ${dayjsCmp.differences.join("; ")}`;
  if (dayjsCmp.differences.length > 0) fail(`${args.dayjs} changed: ${dayjsCmp.differences.join("; ")}`);
  const incomplete = gitleaksNote.includes("downloading") || gitleaksNote.includes("not run") || gitleaksNote.includes("missing");

  console.log("\n=== Summary (for .kiro/specs/warding/real-repo-check.md)");
  console.log(`dayjs HEAD: ${dayjsStart.head}`);
  console.log(`range: ${args.range.from}..${args.range.to}`);
  console.log(`judgmentId: ${judgmentId || "none"}`);
  console.log("\nWardings:");
  for (const row of wardRows) console.log(`- ${row}`);
  if (wholeRepo !== undefined) {
    const byScanner: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};
    for (const f of wholeRepo.findings) {
      byScanner[f.scanner] = (byScanner[f.scanner] ?? 0) + 1;
      bySeverity[`${f.scanner}/${String(f.scanner === "gitleaks" ? "none" : (f as { severity?: unknown }).severity ?? "none")}`] =
        (bySeverity[`${f.scanner}/${String((f as { severity?: unknown }).severity ?? "none")}`] ?? 0) + 1;
    }
    console.log(`- whole-repo pages: ${wholeRepoPages}, warnings: ${wholeRepo.warnings.length}`);
    console.log(`- findings by scanner: ${Object.entries(byScanner).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`);
    console.log(`- findings by scanner/severity: ${Object.entries(bySeverity).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`);
  }
  console.log(`\nOmens: accepted ${omenAccepted}, rejected by code: ${Object.entries(omenRejected).map(([c, n]) => `${c} ${n}`).join(", ") || "none"}${omenNotes.length > 0 ? `, notes: ${omenNotes.join("; ")}` : ""}`);
  console.log(`\nDownload pass: ${downloadSummary}`);
  console.log(`\nPlanted secrets: ${plantedSummary}`);
  console.log(`- gitleaks on planted files: ${gitleaksNote}`);
  console.log(`- clone deleted: ${cloneDeleted}`);
  console.log(`- clone Repo folder under Hades home deleted: ${folderDeleted}`);
  console.log("\nTool calls:");
  for (const row of toolRows) console.log(`- ${row}`);
  console.log(`\nWarnings (${warnings.size}):`);
  for (const w of warnings) console.log(`- ${w}`);
  console.log("\nComparisons:");
  console.log(`- ${args.dayjs} start/end: ${dayjsLine}`);
  console.log("- GitHub Enterprise: covered by recorded-fixture tests only; this check does not exercise it.");
  if (incomplete) console.log("- incomplete: gitleaks not installed");
  console.log(`\nfailures: ${failures}`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
