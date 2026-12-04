// Spike for the warding spec (task 1): check each Scanner on this Windows machine
// before Warding is built on assumptions. Everything happens inside one
// `hades-ward-spike-*` folder in the OS temp directory: two fixture repos (plain
// and split-index, one file with CRLF bytes) and a Scan snapshot built from them.
// Nothing touches the repo under test or ~/.hades.
//
// Run with `HADES_WARDING_SPIKE=1` (otherwise every test skips), `=download` for the second
// pass (checks 10 to 12, task 1.3), `=host-prepare` / `=host-cleanup` for the Host check
// (check 13, task 1.4). A Scanner that
// is not installed is skipped per Scanner, never failing the file. Results are
// printed as `SPIKE {...}` lines (and appended to HADES_SPIKE_RESULTS when set)
// so task 1.2 can record them in `.kiro/specs/warding/spike.md`.
//
// Checks (design "Spike" section) with the exact arguments and environment of
// "Scanner arguments" and `runners/env.ts`:
//  1. version from PATH and from an absolute path, no shell
//  2. no change outside the snapshot + no git child in the fixture repo
//  3. JSON shape and exit codes (no findings / findings / bad argument)
//  4. gitleaks --redact hides a planted fake npm token; .gitleaks.toml beside a
//     single-file target
//  5. OSV --offline without and with a local database, behind the dead proxy
//  6. Opengrep with local rules only, same results behind the dead proxy
//  7. a 1-second timeout kills each Scanner's process tree (stop condition)
//  8. every flag accepted by the installed version
//  9. git hash-object --path on a CRLF checkout equals the ls-tree blob id
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import type { FSWatcher } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerTemp } from "../../src/summon/temp-registry.js";
import { listGit, observeGitDir } from "../helpers/git-dir.js";

/**
 * `1`: first pass (checks 1 to 9) with the Scanners on PATH.
 * `download`: second pass (checks 10 to 12, task 1.3) downloads the official releases into a
 * temporary tools folder, puts it first on PATH, then the first pass runs with those copies.
 */
const SPIKE_MODE = process.env["HADES_WARDING_SPIKE"];
const DOWNLOAD = SPIKE_MODE === "download";
const ENABLED = SPIKE_MODE === "1" || DOWNLOAD;
const HOST_PREPARE = SPIKE_MODE === "host-prepare";
const HOST_CLEANUP = SPIKE_MODE === "host-cleanup";

const execFileP = promisify(execFile);

/** Results go to a file (when HADES_SPIKE_RESULTS is set) so passing runs are recorded too. */
function record(name: string, value: unknown): void {
  const line = JSON.stringify({ name, value });
  const out = process.env["HADES_SPIKE_RESULTS"];
  if (out) appendFileSync(out, `${line}\n`);
  console.log("SPIKE", line);
}

// ---------------------------------------------------------------------------------------------
// Planted values: built at run time from parts, never stored as one literal (Requirement 24.1).
// ---------------------------------------------------------------------------------------------

interface PlantedSecrets {
  aws: string;
  github: string;
  generic: string;
  stripe: string;
  google: string;
}

function shaHex(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

/**
 * Five key-shaped values, one per family the Shared helper knows, built at run time from
 * parts, never stored as one literal (Requirement 24.1). Each is chosen so gitleaks
 * 8.30.1's default config flags it: regex-shaped, high entropy (v8 rules carry entropy
 * thresholds), and NOT a documented example (aws-access-token allowlists values ending in
 * EXAMPLE; github-pat needs 36 chars; gcp-api-key needs AIza plus 35 chars).
 */
function makePlantedSecrets(): PlantedSecrets {
  return {
    // aws-access-token: (AKIA|ASIA|...)[A-Z2-7]{16}, entropy 3.
    aws: ["AK", "IA"].join("") + ["QWER", "TYUP", "ASDF", "GHJK"].join(""),
    // github-pat: ghp_[0-9a-zA-Z]{36}, entropy 3.
    github: ["gh", "p_"].join("") + shaHex("hades-ward-spike-gh").slice(0, 36),
    // generic-api-key: keyword plus a long token.
    generic: shaHex("hades-ward-spike-0"),
    // stripe-access-token.
    stripe: ["sk", "_live_"].join("") + ["Xy9a", "Bc8d", "Ef7g", "Hi6j", "Kl5m", "No4p"].join(""),
    // gcp-api-key: AIza[\w-]{35}, entropy 4.
    google: ["AI", "za"].join("") + ("0123456789abcdef".repeat(3)).slice(0, 35),
  };
}

const PLACEHOLDER_SECRET = "__HADES_PLANTED_SECRET__";

function sanitizePlanted(text: string, planted: string[]): string {
  let out = text;
  for (const p of planted) {
    if (p.length > 0) out = out.split(p).join(PLACEHOLDER_SECRET);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Scanner table
// ---------------------------------------------------------------------------------------------

interface ScannerDef {
  /** Short name used in test titles and recorded files. */
  name: "opengrep" | "gitleaks" | "osv";
  /** Program name on PATH. */
  program: string;
  versionArgs: string[];
  /** Process image name on Windows, for the tasklist check. */
  image: string;
}

const SCANNERS: ScannerDef[] = [
  { name: "opengrep", program: "opengrep", versionArgs: ["--version"], image: "opengrep.exe" },
  { name: "gitleaks", program: "gitleaks", versionArgs: ["version"], image: "gitleaks.exe" },
  { name: "osv", program: "osv-scanner", versionArgs: ["--version"], image: "osv-scanner.exe" },
];

interface Install {
  def: ScannerDef;
  installed: boolean;
  /** Absolute path when found on PATH. */
  absolute: string | null;
  versionText: string;
  version: string | null;
  detail: string;
}

function parseVersion(text: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

// ---------------------------------------------------------------------------------------------
// Process helpers: execFile with an argument array, never a shell, own timer + kill tree.
// ---------------------------------------------------------------------------------------------

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      const k = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      k.on("error", () => {});
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // Already gone.
  }
}

interface ToolResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
  durationMs: number;
}

/** Children still running, so afterAll can kill stragglers before removing the spike folder. */
const liveChildren = new Set<ChildProcess>();

/** Run a program the way `runScanner` will: execFile, args array, no shell, own timeout. */
async function runTool(
  binary: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<ToolResult> {
  const start = Date.now();
  return new Promise<ToolResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, spawnError, durationMs: Date.now() - start });
    };
    const child = execFile(
      binary,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        // POSIX: lead its own process group so killTree(-pid) ends the
        // Scanner and its workers; Windows keeps the taskkill path.
        ...(process.platform !== "win32" ? { detached: true } : {}),
      },
      (error, out, err) => {
        stdout = String(out ?? "");
        stderr = String(err ?? "");
        if (timedOut) return; // finish() already ran from the timer path
        if (!error) {
          finish(0);
          return;
        }
        const code = typeof (error as NodeJS.ErrnoException).code === "number"
          ? Number((error as NodeJS.ErrnoException).code)
          : null;
        if (code !== null) {
          finish(code);
          return;
        }
        finish(null, (error as Error).message);
      },
    );
    liveChildren.add(child);
    child.once("close", () => {
      liveChildren.delete(child);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killTree(child.pid);
      // Bounded wait for exit, then report the timeout.
      const grace = setTimeout(() => finish(null), 5000);
      child.once("exit", () => {
        clearTimeout(grace);
        finish(null);
      });
    }, opts.timeoutMs);
    child.once("error", (e) => {
      if (!timedOut) finish(null, (e as Error).message);
    });
  });
}

async function tasklistHas(image: string): Promise<boolean> {
  try {
    const { stdout } = await execFileP("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"], {
      windowsHide: true,
    });
    return stdout
      .split("\n")
      .some((line) => line.toLowerCase().includes(`"${image.toLowerCase()}"`));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Scanner environment: the allowlist + redirected home/cache/temp + dead proxy of
// `runners/env.ts` (that file is built in task 4; this spike pins down the list that works).
// ---------------------------------------------------------------------------------------------

const KEEP_ENV = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

const DEAD_PROXY = "http://127.0.0.1:9";

function scannerEnv(
  source: NodeJS.ProcessEnv,
  snap: Snapshot,
  opts: { deadProxy: boolean },
): NodeJS.ProcessEnv {
  // Dropped by construction: HADES_*, GIT_*, GITHUB_TOKEN, HADES_LLM_API_KEY,
  // GITLEAKS_*, SEMGREP_*, OPENGREP_*, OSV_SCANNER_* (except the offline DB dir), tokens.
  const upper = new Map<string, string>();
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) upper.set(k.toUpperCase(), v);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const name of KEEP_ENV) {
    const v = upper.get(name);
    if (v !== undefined) env[name] = v;
  }
  const home = path.join(snap.root, "home");
  const roaming = path.join(home, "AppData", "Roaming");
  const local = path.join(home, "AppData", "Local");
  env["HOME"] = home;
  env["USERPROFILE"] = home;
  env["APPDATA"] = roaming;
  env["LOCALAPPDATA"] = local;
  env["XDG_CONFIG_HOME"] = path.join(home, ".config");
  env["XDG_CACHE_HOME"] = path.join(home, ".cache");
  env["XDG_DATA_HOME"] = path.join(home, ".local", "share");
  const tmp = path.join(snap.root, "tmp");
  env["TMP"] = tmp;
  env["TEMP"] = tmp;
  env["TMPDIR"] = tmp;
  if (opts.deadProxy) {
    for (const n of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      env[n] = DEAD_PROXY;
    }
    env["NO_PROXY"] = "";
    env["no_proxy"] = "";
  } else {
    for (const n of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) {
      const v = upper.get(n);
      if (v !== undefined) env[n] = v;
    }
  }
  // OSV offline database location comes from the REAL environment (Requirement 13.4).
  const dbVar = upper.get("OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY");
  env["OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"] = dbVar && dbVar.length > 0
    ? process.env["OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"] ?? dbVar
    : defaultOsvDbDir(source);
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["LC_ALL"] = "C";
  return env;
}

/** Where OSV-Scanner documents its local database by default, from the real environment. */
function defaultOsvDbDir(source: NodeJS.ProcessEnv): string {
  const upper = new Map<string, string>();
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) upper.set(k.toUpperCase(), v);
  }
  const localAppData = upper.get("LOCALAPPDATA");
  if (process.platform === "win32" && localAppData) return path.join(localAppData, "osv-scanner");
  const xdg = upper.get("XDG_CACHE_HOME");
  if (xdg) return path.join(xdg, "osv-scanner");
  const home = upper.get("HOME") ?? upper.get("USERPROFILE") ?? os.homedir();
  if (process.platform === "darwin") return path.join(home, "Library", "Caches", "osv-scanner");
  return path.join(home, ".cache", "osv-scanner");
}

// ---------------------------------------------------------------------------------------------
// Fixture + snapshot, all inside one hades-ward-spike-* folder.
// ---------------------------------------------------------------------------------------------

interface Snapshot {
  root: string;
  src: string;
  work: string;
  out: string;
  empty: string;
}

function gitSync(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CEILING_DIRECTORIES",
  ] as const)
    delete env[name];
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
  });
}

// ---------------------------------------------------------------------------------------------
// Host check (check 13, task 1.4): a fixture repo whose test command waits 90 s, so one Kiro
// `resurrect` call takes longer than 90 s (baseline + one run). No `hades-` prefix on purpose:
// the temp-leak guard ignores it, and it is the user's Kiro call, not this file, that runs it.
// ---------------------------------------------------------------------------------------------

const HOST_PREFIX = "ward-spike-host-";
const HOST_DIR_RE = /^ward-spike-host-[0-9a-f]{8}$/;

function hostDirs(): string[] {
  return readdirSync(os.tmpdir(), { withFileTypes: true })
    .filter((e) => e.isDirectory() && HOST_DIR_RE.test(e.name))
    .map((e) => path.join(os.tmpdir(), e.name))
    .sort();
}

describe.skipIf(!HOST_PREPARE)("warding spike: Host check fixture", () => {
  it("creates ward-spike-host-<8 hex> with one bug-fix commit and a 90 s test", () => {
    let dir = "";
    do {
      dir = path.join(os.tmpdir(), `${HOST_PREFIX}${randomBytes(4).toString("hex")}`);
    } while (existsSync(dir));
    mkdirSync(dir);
    gitSync(dir, "init", "-q");
    gitSync(dir, "config", "user.name", "Hades Host Check");
    gitSync(dir, "config", "user.email", "host-check@example.invalid");
    gitSync(dir, "config", "core.autocrlf", "false");
    gitSync(dir, "config", "commit.gpgsign", "false");

    writeFileSync(
      path.join(dir, "package.json"),
      `${JSON.stringify({ name: "ward-spike-host", private: true, scripts: { test: "node test.js" } }, null, 2)}\n`,
    );
    writeFileSync(
      path.join(dir, "test.js"),
      [
        'const { add } = require("./src/calc.js");',
        'console.log("host-check test: waiting 90 s");',
        "setTimeout(() => {",
        "  if (add(2, 3) !== 5) {",
        '    console.error("host-check test: add is broken");',
        "    process.exitCode = 1;",
        "    return;",
        "  }",
        '  console.log("host-check test: ok");',
        "}, 90_000);",
        "",
      ].join("\n"),
    );
    mkdirSync(path.join(dir, "src"));
    writeFileSync(
      path.join(dir, "src", "calc.js"),
      '"use strict";\n\nfunction add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n',
    );
    gitSync(dir, "add", "-A");
    gitSync(dir, "commit", "-q", "-m", "initial calculator");

    // The bug-fix commit the Host will resurrect: a non-test change, message with "fix".
    writeFileSync(
      path.join(dir, "src", "calc.js"),
      '"use strict";\n\nfunction add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n',
    );
    gitSync(dir, "add", "-A");
    gitSync(dir, "commit", "-q", "-m", "fix: make add return the sum");

    const head = gitSync(dir, "rev-parse", "HEAD").trim();
    const log = gitSync(dir, "log", "--format=%h %s").trim().split("\n");
    record("host-prepare", { dir, head, commits: log, testCommand: "npm test", waitSeconds: 90 });
    console.log(`HOST_CHECK_FIXTURE=${dir}`);
    console.log(`HOST_CHECK_PROMPT=Use Hades resurrect on ${dir} with limit 1.`);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(log).toHaveLength(2);
  });
});

describe.skipIf(!HOST_CLEANUP)("warding spike: Host check cleanup", () => {
  it("deletes every ward-spike-host-<8 hex> folder", () => {
    const dirs = hostDirs();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    const left = hostDirs();
    record("host-cleanup", { removed: dirs.map((d) => path.basename(d)), left });
    console.log(`HOST_CHECK_CLEANUP removed=${dirs.length} left=${left.length}`);
    expect(left).toEqual([]);
  });
});

/** Full listing (names, sizes, mtimes) of a folder; missing folders record as <missing>. */
function listTree(root: string, prefix: string, topOnly = false): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(root)) {
    out.set(prefix, "<missing>");
    return out;
  }
  if (topOnly) {
    for (const name of readdirSync(root).sort()) {
      out.set(`${prefix}/${name}`, "<top>");
    }
    return out;
  }
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const a = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(a);
      out.set(`${prefix}/${r}`, st.isDirectory() ? "dir" : `${st.size}:${st.mtimeMs}`);
      if (st.isDirectory()) walk(a, r);
    }
  };
  walk(root, "");
  return out;
}

/** Folders the Scanners document (plus the top level of each home root) for check 2. */
function homeWatchRoots(): { key: string; dir: string; topOnly: boolean }[] {
  const profile = process.env["USERPROFILE"] ?? os.homedir();
  const appData = process.env["APPDATA"] ?? path.join(profile, "AppData", "Roaming");
  const localAppData = process.env["LOCALAPPDATA"] ?? path.join(profile, "AppData", "Local");
  return [
    { key: "opengrep-home", dir: path.join(profile, ".opengrep"), topOnly: false },
    { key: "semgrep-home", dir: path.join(profile, ".semgrep"), topOnly: false },
    { key: "osv-home", dir: path.join(localAppData, "osv-scanner"), topOnly: false },
    { key: "cache-home", dir: path.join(profile, ".cache"), topOnly: false },
    { key: "gitleaks-home", dir: path.join(appData, "gitleaks"), topOnly: false },
    { key: "profile-top", dir: profile, topOnly: true },
    { key: "appdata-top", dir: appData, topOnly: true },
    { key: "localappdata-top", dir: localAppData, topOnly: true },
  ];
}

function snapshotOutside(repoDir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [rel, v] of listTree(repoDir, "repo")) out.set(rel, v);
  for (const [rel, v] of listTree(path.join(repoDir, ".git"), "git")) out.set(rel, v);
  for (const root of homeWatchRoots()) {
    for (const [rel, v] of listTree(root.dir, root.key, root.topOnly)) out.set(rel, v);
  }
  return out;
}

function diffSnapshots(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of after) {
    if (!before.has(k)) out.push(`added ${k}`);
    else if (before.get(k) !== v) out.push(`changed ${k} (${before.get(k)} -> ${v})`);
  }
  for (const k of before.keys()) if (!after.has(k)) out.push(`removed ${k}`);
  return out.sort();
}

function watchRepo(repoDir: string): { stop(): Promise<string[]> } {
  const events = new Set<string>();
  const w: FSWatcher = watch(repoDir, { recursive: true }, (_type, name) => {
    if (name) events.add(String(name).replace(/\\/g, "/"));
  });
  return {
    async stop() {
      await new Promise((r) => setTimeout(r, 150));
      w.close();
      return [...events].sort();
    },
  };
}

/**
 * Problem files for check 3: an eval call, five planted fake keys (one per family the Shared
 * helper knows, each on a keyword line so gitleaks flags it), an old pinned package.
 */
function problemFiles(secrets: PlantedSecrets): Record<string, string> {
  const leak = [
    `const aws_access_key_id = "${secrets.aws}";`,
    `const github_token = "${secrets.github}";`,
    `const api_key = "${secrets.generic}";`,
    `const stripe_secret = "${secrets.stripe}";`,
    `const google_api_key = "${secrets.google}";`,
    `// fake keys built at run time, only for this spike`,
  ].join("\n");
  return {
    "src/app.js": `function run(userInput) {\n  eval(userInput);\n}\nmodule.exports = { run };\n`,
    "src/leak.js": `${leak}\nmodule.exports = {};\n`,
    "package-lock.json": JSON.stringify(
      {
        name: "ward-spike",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: {
          "": { name: "ward-spike", version: "1.0.0" },
          "node_modules/lodash": { version: "4.17.20", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz" },
        },
      },
      null,
      2,
    ),
  };
}

// ---------------------------------------------------------------------------------------------
// Second pass (checks 10 to 12): official release assets, redirect hosts, run from a tools
// folder. Runs only with HADES_WARDING_SPIKE=download. Network: one unauthenticated GitHub API
// GET per Scanner, the checksum files, and the Windows x64 assets (the only ones used on this
// machine, so the only ones hashed locally, Requirement 1.5.1). No token is ever sent.
// ---------------------------------------------------------------------------------------------

type PlatformKey = "win32-x64" | "win32-arm64" | "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64";
const PLATFORMS: PlatformKey[] = ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"];

interface ReleaseDef {
  tool: "opengrep" | "gitleaks" | "osv-scanner";
  repo: string;
  /** Minimum from the first pass (spike.md, Requirement 3.5). */
  minimum: string;
  /** Official asset name per platform, from the release version; null = no official asset. */
  asset(version: string, p: PlatformKey): string | null;
  /** Checksum file name, or null when the release publishes none. */
  checksums(version: string): string | null;
  program: string;
  /** Download every platform's asset (not only Windows x64) to read the archive layout. */
  downloadAll: boolean;
}

const RELEASES: ReleaseDef[] = [
  {
    tool: "opengrep",
    repo: "opengrep/opengrep",
    minimum: "2.1.0",
    asset: (_v, p) => ({
      "win32-x64": "opengrep_windows_x86.zip",
      "win32-arm64": null,
      "linux-x64": "opengrep_linux_x86",
      "linux-arm64": "opengrep_linux_aarch64",
      "darwin-x64": "opengrep_osx_x86",
      "darwin-arm64": "opengrep_osx_arm64",
    })[p],
    checksums: () => null,
    program: "opengrep.exe",
    downloadAll: false,
  },
  {
    tool: "gitleaks",
    repo: "gitleaks/gitleaks",
    minimum: "8.30.1",
    asset: (v, p) => ({
      "win32-x64": `gitleaks_${v}_windows_x64.zip`,
      "win32-arm64": `gitleaks_${v}_windows_arm64.zip`,
      "linux-x64": `gitleaks_${v}_linux_x64.tar.gz`,
      "linux-arm64": `gitleaks_${v}_linux_arm64.tar.gz`,
      "darwin-x64": `gitleaks_${v}_darwin_x64.tar.gz`,
      "darwin-arm64": `gitleaks_${v}_darwin_arm64.tar.gz`,
    })[p],
    checksums: (v) => `gitleaks_${v}_checksums.txt`,
    program: "gitleaks.exe",
    // Requirement 1.5.1: only the asset used on this machine is downloaded and hashed.
    downloadAll: false,
  },
  {
    tool: "osv-scanner",
    repo: "google/osv-scanner",
    minimum: "2.7.1",
    asset: (_v, p) => ({
      "win32-x64": "osv-scanner_windows_amd64.exe",
      "win32-arm64": "osv-scanner_windows_arm64.exe",
      "linux-x64": "osv-scanner_linux_amd64",
      "linux-arm64": "osv-scanner_linux_arm64",
      "darwin-x64": "osv-scanner_darwin_amd64",
      "darwin-arm64": "osv-scanner_darwin_arm64",
    })[p],
    checksums: () => "osv-scanner_SHA256SUMS",
    program: "osv-scanner.exe",
    downloadAll: false,
  },
];

function versionAtLeast(v: string, min: string): boolean {
  const a = v.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

const HEADERS = { "user-agent": "hades", accept: "application/octet-stream" };

/** GET with manual redirects, recording every hop's host. https only, at most 5 hops. */
async function fetchTraced(url: string): Promise<{ bytes: Buffer; hops: string[]; finalUrl: string }> {
  const hops: string[] = [];
  let current = new URL(url);
  for (let i = 0; i <= 5; i++) {
    if (current.protocol !== "https:") throw new Error(`refused non-https hop ${current.host}`);
    hops.push(current.host);
    const res = await fetch(current, { redirect: "manual", headers: HEADERS });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) throw new Error(`redirect without location from ${current.host}`);
      current = new URL(loc, current);
      continue;
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status} from ${current.host}`);
    return { bytes: Buffer.from(await res.arrayBuffer()), hops, finalUrl: current.origin };
  }
  throw new Error("more than 5 redirects");
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** `<hex>  <name>` lines (sha256sum format, optional `*` before the name). */
function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (m) out.set(m[2]!, m[1]!.toLowerCase());
  }
  return out;
}

/** Windows' own bsdtar (reads zip and tar.gz); the engine will use its own reader (task 14.3). */
const SYSTEM_TAR = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe");

function listArchive(file: string): string[] {
  return execFileSync(SYSTEM_TAR, ["-tf", file], { encoding: "utf8", windowsHide: true })
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
}

const LICENCE_RE = /(^|\/)(licen[cs]e|copying|notice)[^/]*$/i;

let TOOLS_ROOT = "";

describe.skipIf(!DOWNLOAD)("warding spike: second pass (downloads)", () => {
  const originalPath = process.env["PATH"] ?? "";

  beforeAll(() => {
    TOOLS_ROOT = mkdtempSync(path.join(os.tmpdir(), "hades-ward-spike-tools-"));
    registerTemp(TOOLS_ROOT);
  });

  it("checks 10 to 12: release assets, redirect hosts, Windows x64 copies run from the tools folder", { timeout: 1_800_000 }, async () => {
    const toolDirs: string[] = [];
    const allHosts = new Set<string>();
    for (const rel of RELEASES) {
      // Check 10: one unauthenticated API GET for the latest release.
      const apiRes = await fetch(`https://api.github.com/repos/${rel.repo}/releases/latest`, {
        headers: { "user-agent": "hades", accept: "application/vnd.github+json" },
      });
      expect(apiRes.status).toBe(200);
      const release = (await apiRes.json()) as {
        tag_name: string;
        prerelease: boolean;
        assets: { name: string; size: number; digest?: string | null; browser_download_url: string }[];
      };
      const version = release.tag_name.replace(/^v/, "");
      const meetsMinimum = versionAtLeast(version, rel.minimum);
      const byName = new Map(release.assets.map((a) => [a.name, a]));

      let checksumMap = new Map<string, string>();
      let checksumHops: string[] = [];
      const checksumName = rel.checksums(version);
      if (checksumName && byName.has(checksumName)) {
        const c = await fetchTraced(`https://github.com/${rel.repo}/releases/download/${release.tag_name}/${checksumName}`);
        checksumMap = parseChecksums(c.bytes.toString("utf8"));
        checksumHops = c.hops;
        c.hops.forEach((h) => allHosts.add(h));
      }

      const toolDir = path.join(TOOLS_ROOT, rel.tool, version);
      mkdirSync(toolDir, { recursive: true });
      const platforms: Record<string, unknown> = {};
      let runResult: Record<string, unknown> = {};

      for (const p of PLATFORMS) {
        const name = rel.asset(version, p);
        const meta = name ? byName.get(name) : undefined;
        if (!name || !meta) {
          platforms[p] = { supported: false };
          continue;
        }
        const url = `https://github.com/${rel.repo}/releases/download/${release.tag_name}/${name}`;
        const apiDigest = meta.digest?.startsWith("sha256:") ? meta.digest.slice(7).toLowerCase() : null;
        const fromChecksumFile = checksumMap.get(name) ?? null;
        const entry: Record<string, unknown> = {
          supported: true,
          file: name,
          url,
          size: meta.size,
          kind: name.endsWith(".zip") ? "zip" : name.endsWith(".tar.gz") ? "tar.gz" : "raw",
          sha256FromChecksumFile: fromChecksumFile,
          sha256FromApiDigest: apiDigest,
        };
        if (p === "win32-x64" || rel.downloadAll) {
          const dl = await fetchTraced(url);
          dl.hops.forEach((h) => allHosts.add(h));
          const hash = sha256(dl.bytes);
          entry["sha256Downloaded"] = hash;
          entry["sizeDownloaded"] = dl.bytes.length;
          entry["hops"] = dl.hops;
          entry["matchesChecksumFile"] = fromChecksumFile === null ? null : fromChecksumFile === hash;
          entry["matchesApiDigest"] = apiDigest === null ? null : apiDigest === hash;
          expect(dl.bytes.length).toBe(meta.size);
          if (fromChecksumFile !== null) expect(hash).toBe(fromChecksumFile);
          if (apiDigest !== null) expect(hash).toBe(apiDigest);
          const assetFile = path.join(TOOLS_ROOT, `${rel.tool}-${p}-${name}`);
          writeFileSync(assetFile, dl.bytes);
          if (entry["kind"] !== "raw") {
            const listing = listArchive(assetFile);
            entry["entries"] = listing;
            entry["licenceFiles"] = listing.filter((l) => LICENCE_RE.test(l));
          }
          if (p === "win32-x64") {
            // Check 12: unpack (Windows tar for the spike) and run from the tools folder.
            if (entry["kind"] === "raw") {
              writeFileSync(path.join(toolDir, rel.program), dl.bytes);
            } else {
              execFileSync(SYSTEM_TAR, ["-xf", assetFile, "-C", toolDir], { windowsHide: true });
            }
            // The program may sit in a subfolder of the archive.
            const found = findFile(toolDir, rel.program);
            entry["program"] = found ? path.relative(toolDir, found).replace(/\\/g, "/") : null;
            if (found) {
              const dir = path.dirname(found);
              entry["keptBesideProgram"] = readdirSync(dir).filter((n) => n !== rel.program).sort();
              entry["zoneIdentifier"] = hasZoneIdentifier(found);
              const def = SCANNERS.find((s) => s.image === rel.program)!;
              const start = Date.now();
              const r = await runTool(found, def.versionArgs, { cwd: dir, env: minimalEnv(), timeoutMs: 120_000 });
              runResult = {
                code: r.code,
                spawnError: r.spawnError ?? null,
                timedOut: r.timedOut,
                firstRunMs: Date.now() - start,
                versionText: `${r.stdout}\n${r.stderr}`.trim().slice(0, 300),
                version: parseVersion(`${r.stdout}\n${r.stderr}`),
              };
              toolDirs.push(dir);
            }
          }
          rmSync(assetFile, { force: true });
        }
        platforms[p] = entry;
      }

      record(`check10 ${rel.tool}`, {
        tag: release.tag_name,
        version,
        prerelease: release.prerelease,
        minimum: rel.minimum,
        meetsMinimum,
        checksumFile: checksumName && byName.has(checksumName) ? checksumName : null,
        checksumHops,
        platforms,
      });
      record(`check12 ${rel.tool}`, runResult);
      expect(meetsMinimum).toBe(true);
    }
    record("check11 hosts", { hosts: [...allHosts].sort() });
    // Put the tools folder first on PATH so the first pass (checks 1 to 8) runs these copies.
    process.env["PATH"] = [...toolDirs, originalPath].join(path.delimiter);
    record("check12 PATH", { prepended: toolDirs.map((d) => path.relative(TOOLS_ROOT, d)) });
  });

  // TOOLS_ROOT stays until the first pass is done; the file-level afterAll removes it.
});

/** Version runs from the tools folder get only the allowlisted variables, never a token. */
function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && KEEP_ENV.has(k.toUpperCase())) env[k] = v;
  }
  env["TMP"] = TOOLS_ROOT;
  env["TEMP"] = TOOLS_ROOT;
  return env;
}

function findFile(root: string, name: string): string | null {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) return abs;
    if (entry.isDirectory()) {
      const inner = findFile(abs, name);
      if (inner) return inner;
    }
  }
  return null;
}

/** Mark of the Web: an NTFS alternate data stream named Zone.Identifier. */
function hasZoneIdentifier(file: string): boolean {
  if (process.platform !== "win32") return false;
  try {
    readFileSync(`${file}:Zone.Identifier`);
    return true;
  } catch {
    return false;
  }
}

afterAll(async () => {
  if (!TOOLS_ROOT) return;
  // A Scanner just killed by check 7 can hold its .exe for a moment on Windows.
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(TOOLS_ROOT, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  rmSync(TOOLS_ROOT, { recursive: true, force: true });
});

describe.skipIf(!ENABLED)("warding spike", () => {
  let spikeRoot = "";
  let repoDir = "";
  let splitRepoDir = "";
  let snap: Snapshot = { root: "", src: "", work: "", out: "", empty: "" };
  let secrets: PlantedSecrets = { aws: "", github: "", generic: "", stripe: "", google: "" };
  const installs = new Map<string, Install>();
  /** All planted values as a list, for absence checks and sanitising. */
  const plantedList = (): string[] => [secrets.aws, secrets.github, secrets.generic, secrets.stripe, secrets.google];

  beforeAll(async () => {
    spikeRoot = mkdtempSync(path.join(os.tmpdir(), "hades-ward-spike-"));
    registerTemp(spikeRoot);
    RECORD_ROOT = spikeRoot;
    secrets = makePlantedSecrets();

    // Fixture repo (plain): LF blobs, one file later checked out as CRLF.
    repoDir = path.join(spikeRoot, "fixture");
    mkdirSync(repoDir, { recursive: true });
    gitSync(spikeRoot, "init", "-q", "fixture");
    gitSync(repoDir, "config", "user.name", "Hades Spike");
    gitSync(repoDir, "config", "user.email", "spike@example.invalid");
    gitSync(repoDir, "config", "core.autocrlf", "false");
    gitSync(repoDir, "config", "commit.gpgsign", "false");
    for (const [rel, content] of Object.entries(problemFiles(secrets))) {
      const abs = path.join(repoDir, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n");
    // LF blob whose checkout becomes CRLF under core.autocrlf=true (check 9).
    writeFileSync(path.join(repoDir, "crlf.txt"), "line one\nline two\n");
    gitSync(repoDir, "add", "-A");
    gitSync(repoDir, "commit", "-q", "-m", "spike fixture");

    // Split-index variant of the same content.
    splitRepoDir = path.join(spikeRoot, "fixture-split");
    mkdirSync(splitRepoDir, { recursive: true });
    gitSync(spikeRoot, "init", "-q", "fixture-split");
    gitSync(splitRepoDir, "config", "user.name", "Hades Spike");
    gitSync(splitRepoDir, "config", "user.email", "spike@example.invalid");
    gitSync(splitRepoDir, "config", "core.autocrlf", "false");
    gitSync(splitRepoDir, "config", "commit.gpgsign", "false");
    for (const [rel, content] of Object.entries(problemFiles(secrets))) {
      const abs = path.join(splitRepoDir, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    writeFileSync(path.join(splitRepoDir, ".gitignore"), "node_modules/\n");
    writeFileSync(path.join(splitRepoDir, "crlf.txt"), "line one\nline two\n");
    gitSync(splitRepoDir, "add", "-A");
    gitSync(splitRepoDir, "commit", "-q", "-m", "spike fixture");
    gitSync(splitRepoDir, "config", "core.splitIndex", "true");
    gitSync(splitRepoDir, "update-index", "--split-index");

    // Scan snapshot built from the plain fixture (working-tree bytes).
    const root = path.join(spikeRoot, "snap");
    snap = {
      root,
      src: path.join(root, "src"),
      work: path.join(root, "work"),
      out: path.join(root, "out"),
      empty: path.join(root, "empty"),
    };
    for (const d of [snap.src, snap.work, snap.out, snap.empty, path.join(root, "home"), path.join(root, "tmp")]) {
      mkdirSync(d, { recursive: true });
    }
    SPIKE_PACK_DIR = writeSpikeRulePack(spikeRoot);
    // Untracked in-place secret target for checks 2 and 4 (never copied into the snapshot,
    // so Opengrep and the snapshot gitleaks run never see it).
    writeFileSync(path.join(repoDir, "secret.env"), `api_key = "${secrets.generic}"\n`);
    const copyRel = [...Object.keys(problemFiles(secrets)), ".gitignore", "crlf.txt"];
    for (const rel of copyRel) {
      const abs = path.join(snap.src, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, readFileSync(path.join(repoDir, rel)));
    }

    // Detect scanners (bare name on PATH, then absolute path for check 1), in parallel:
    // a cold 200 MB binary plus Defender can push sequential runs past the hook timeout.
    await Promise.all(SCANNERS.map(async (def) => {
      let installed = false;
      let absolute: string | null = null;
      let versionText = "";
      let version: string | null = null;
      let detail = "";
      try {
        const r = await runTool(def.program, def.versionArgs, {
          cwd: snap.work,
          env: scannerEnv(process.env, snap, { deadProxy: true }),
          timeoutMs: 60_000,
        });
        installed = r.spawnError === undefined;
        versionText = `${r.stdout}\n${r.stderr}`.trim();
        version = parseVersion(versionText);
        detail = `code=${r.code} timedOut=${r.timedOut} spawnError=${r.spawnError ?? "<none>"}`;
        if (installed) {
          try {
            const w = await execFileP("where", [def.program], { windowsHide: true });
            const first = String(w.stdout).split("\n").map((s) => s.trim()).filter(Boolean)[0];
            if (first && path.isAbsolute(first) && existsSync(first)) absolute = first;
            else detail += ` where-first-line=${first ?? "<none>"}`;
          } catch (e) {
            detail += ` where failed: ${(e as Error).message}`;
          }
        } else {
          detail += " (not on PATH)";
        }
      } catch (e) {
        detail = `detection threw: ${(e as Error).message}`;
      }
      installs.set(def.name, { def, installed, absolute, versionText, version, detail });
    }));

    record("env", {
      node: process.version,
      git: gitSync(repoDir, "--version").trim(),
      platform: process.platform,
      scanners: [...installs.values()].map((i) => ({
        name: i.def.name,
        installed: i.installed,
        absolute: i.absolute,
        version: i.version,
        versionText: i.versionText.slice(0, 500),
        detail: i.detail,
      })),
      args: {
        opengrep: opengrepArgs("<rulePackDir>", "<out>/opengrep.json", "<src>"),
        gitleaksSnapshot: gitleaksArgs("<snap>/empty", "<out>/gitleaks-0.json", "<src>", 300),
        gitleaksSingle: ["<abs secret file> with --report-path <out>/gitleaks-secret-<n>.json"],
        osv: osvArgs("<src>", "online"),
        osvOffline: osvArgs("<src>", "offline"),
      },
      envNames: {
        keep: [...KEEP_ENV],
        redirect: ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TMP", "TEMP", "TMPDIR"],
        deadProxy: ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"],
        osvDb: "OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY",
        trace: "GIT_TRACE2_EVENT",
      },
      osvDbDefault: defaultOsvDbDir(process.env),
    });
  }, 180_000);

  afterAll(async () => {
    // Kill any straggler first: on Windows a child with its cwd inside the spike folder
    // locks it and rmSync throws EPERM.
    for (const child of liveChildren) {
      try {
        if (child.pid !== undefined) killTree(child.pid);
      } catch {
        // Already gone.
      }
    }
    const quietUntil = Date.now() + 10_000;
    while (liveChildren.size > 0 && Date.now() < quietUntil) {
      await new Promise((r) => setTimeout(r, 200));
    }
    // Keep recorded fixtures (under the repo) but remove the whole spike folder.
    // Retry: a just-exited child can hold the folder briefly on Windows.
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        rmSync(spikeRoot, { recursive: true, force: true });
        return;
      } catch (e) {
        lastError = e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    throw lastError;
  });

  function requireInstalled(name: "opengrep" | "gitleaks" | "osv"): Install | null {
    const i = installs.get(name);
    if (!i || !i.installed) {
      record(`skip ${name}`, { reason: "not installed", detail: i?.detail ?? "<no detection>" });
      console.log(`SKIP ${name}: not installed (${i?.detail ?? "no detection"})`);
      return null;
    }
    return i;
  }

  /**
   * Checks 2/3/8 run each Scanner the way it will really run: gitleaks and Opengrep behind
   * the dead proxy, OSV online with the user's own proxy (the default mode).
   */
  function scanEnv(def: ScannerDef): NodeJS.ProcessEnv {
    return scannerEnv(process.env, snap, { deadProxy: def.name !== "osv" });
  }

  // -------------------------------------------------------------------------------------------
  // Check 1: version from PATH and from the absolute path, no shell.
  // -------------------------------------------------------------------------------------------

  it("check 1: each Scanner prints a parsable version from PATH and by absolute path", async () => {
    for (const def of SCANNERS) {
      const i = installs.get(def.name);
      if (!i || !i.installed) {
        record(`check1 ${def.name}`, { installed: false, detail: i?.detail });
        continue;
      }
      const byAbsolute = i.absolute
        ? await runTool(i.absolute, def.versionArgs, {
          cwd: snap.work,
          env: scannerEnv(process.env, snap, { deadProxy: true }),
          timeoutMs: 10_000,
        })
        : null;
      const result = {
        installed: true,
        bareVersion: i.version,
        bareVersionText: i.versionText.slice(0, 500),
        absolute: i.absolute,
        absoluteVersion: byAbsolute ? parseVersion(`${byAbsolute.stdout}\n${byAbsolute.stderr}`) : null,
        absoluteCode: byAbsolute?.code,
        absoluteMatchesBare: byAbsolute
          ? parseVersion(`${byAbsolute.stdout}\n${byAbsolute.stderr}`) === i.version
          : null,
      };
      record(`check1 ${def.name}`, result);
      expect(i.version, `${def.program} version parses`).not.toBeNull();
      if (i.absolute) expect(result.absoluteMatchesBare).toBe(true);
    }
  });

  // -------------------------------------------------------------------------------------------
  // Check 2: nothing changes outside the snapshot; no git child in the fixture repo.
  // -------------------------------------------------------------------------------------------

  it("check 2: Scanners write only inside the snapshot and start no git in the fixture repo", { timeout: 300_000 }, async () => {
    for (const def of SCANNERS) {
      const i = requireInstalled(def.name);
      if (!i) continue;
      const traceFile = path.join(snap.root, `trace2-${def.name}.log`);
      const env = { ...scanEnv(def), GIT_TRACE2_EVENT: traceFile };
      const before = snapshotOutside(repoDir);
      const watcher = watchRepo(repoDir);
      const args = scanArgsFor(def.name, snap, 300);
      const r = await runTool(def.program, args, { cwd: snap.work, env, timeoutMs: 120_000 });
      const events = await watcher.stop();
      const after = snapshotOutside(repoDir);
      const changes = diffSnapshots(before, after);
      let traceMentionsFixture = false;
      try {
        if (existsSync(traceFile)) {
          const trace = readFileSync(traceFile, "utf8");
          traceMentionsFixture =
            trace.includes(repoDir) || trace.includes(repoDir.replace(/\\/g, "/"));
        }
      } catch {
        traceMentionsFixture = false;
      }
      const result = {
        code: r.code,
        timedOut: r.timedOut,
        spawnError: r.spawnError ?? null,
        outsideChanges: changes,
        repoWatchEvents: events,
        traceFileExists: existsSync(traceFile),
        traceMentionsFixture,
      };
      record(`check2 ${def.name}`, result);
      // STOP CONDITION: any write outside the snapshot, or git touching the fixture repo,
      // stops work on this Scanner until the user decides.
      expect(changes, `${def.name} must not change anything outside the snapshot`).toEqual([]);
      expect(traceMentionsFixture, `${def.name} must not run git in the fixture repo`).toBe(false);
    }
    // Gitleaks also reads Secret files in place inside the repo; that form (`dir` with the
    // file as target) must not touch git either.
    const gi = requireInstalled("gitleaks");
    if (gi) {
      const traceFile = path.join(snap.root, "trace2-gitleaks-inplace.log");
      const env = { ...scannerEnv(process.env, snap, { deadProxy: true }), GIT_TRACE2_EVENT: traceFile };
      const before = snapshotOutside(repoDir);
      const watcher = watchRepo(repoDir);
      const out = path.join(snap.out, "gitleaks-inplace.json");
      const target = path.join(repoDir, "secret.env");
      const r = await runTool("gitleaks", gitleaksArgs(path.join(snap.root, "empty"), out, target, 120), {
        cwd: snap.work,
        env,
        timeoutMs: 120_000,
      });
      const events = await watcher.stop();
      const changes = diffSnapshots(before, snapshotOutside(repoDir));
      let traceMentionsFixture = false;
      try {
        if (existsSync(traceFile)) {
          const trace = readFileSync(traceFile, "utf8");
          traceMentionsFixture =
            trace.includes(repoDir) || trace.includes(repoDir.replace(/\\/g, "/"));
        }
      } catch {
        traceMentionsFixture = false;
      }
      const reportRecords = tryParseJson(existsSync(out) ? readFileSync(out, "utf8") : "null");
      record("check2 gitleaks-inplace", {
        code: r.code,
        timedOut: r.timedOut,
        outsideChanges: changes,
        repoWatchEvents: events,
        traceMentionsFixture,
        findings: Array.isArray(reportRecords) ? reportRecords.length : "<not an array>",
      });
      expect(changes, "in-place gitleaks must not change anything outside the snapshot").toEqual([]);
      expect(traceMentionsFixture, "in-place gitleaks must not run git in the fixture repo").toBe(false);
      expect(Array.isArray(reportRecords) ? reportRecords.length : -1, "in-place scan reports the secret file").toBeGreaterThanOrEqual(1);
    }
  });

  // -------------------------------------------------------------------------------------------
  // Check 3: JSON shape and exit codes.
  // -------------------------------------------------------------------------------------------

  it("check 3: JSON output parses into Finding fields; exit codes for empty/problems/bad-arg", { timeout: 300_000 }, async () => {
    // Empty folder: the "no findings" case.
    const emptySrc = path.join(spikeRoot, "empty-src");
    mkdirSync(emptySrc, { recursive: true });
    writeFileSync(path.join(emptySrc, "clean.txt"), "nothing here\n");
    for (const def of SCANNERS) {
      const i = requireInstalled(def.name);
      if (!i) continue;
      const env = scanEnv(def);
      const tag = `check3-${def.name}`;
      const emptyReport = path.join(snap.out, `${tag}-empty.json`);
      const fullReport = path.join(snap.out, `${tag}-report.json`);
      const argsFor = (src: string, report: string): string[] => {
        if (def.name === "opengrep") return opengrepArgs(SPIKE_PACK_DIR, report, src);
        if (def.name === "gitleaks") {
          return gitleaksArgs(path.join(snap.root, "empty"), report, src, 120);
        }
        return osvArgs(src, "online");
      };
      const noFindings = await runTool(def.program, argsFor(emptySrc, emptyReport), {
        cwd: snap.work,
        env,
        timeoutMs: 120_000,
      });
      const findings = await runTool(def.program, argsFor(snap.src, fullReport), {
        cwd: snap.work,
        env,
        timeoutMs: 120_000,
      });
      const badArg = await runTool(def.program, ["--no-such-flag-hades-spike"], {
        cwd: snap.work,
        env,
        timeoutMs: 30_000,
      });
      // The JSON artifact each Scanner actually produces: opengrep and gitleaks write a
      // report file, OSV prints to stdout.
      const artifact = def.name === "osv"
        ? findings.stdout
        : existsSync(fullReport) ? readFileSync(fullReport, "utf8") : "<no report>";
      const base = {
        emptyCode: noFindings.code,
        findingsCode: findings.code,
        findingsTimedOut: findings.timedOut,
        badArgCode: badArg.code,
        badArgStderrTail: badArg.stderr.slice(-500),
      };
      expect(findings.timedOut, `${def.name} findings run must complete`).toBe(false);
      if (def.name === "opengrep") {
        const parsed = tryParseJson(artifact) as {
          results?: { check_id?: unknown; path?: unknown; start?: unknown; end?: unknown; extra?: unknown }[];
        } | null;
        const results = parsed !== null && Array.isArray(parsed.results) ? parsed.results : [];
        const first = results[0] as
          | { check_id?: unknown; path?: unknown; start?: { line?: unknown }; extra?: { severity?: unknown; message?: unknown; lines?: unknown; metadata?: unknown } }
          | undefined;
        record(`check3 ${def.name}`, {
          ...base,
          results: results.length,
          checkId: typeof first?.check_id === "string" ? first.check_id.slice(-60) : typeof first?.check_id,
          startLine: (first?.start as { line?: unknown } | undefined)?.line,
          severity: (first?.extra as { severity?: unknown } | undefined)?.severity,
          hasMessage: typeof (first?.extra as { message?: unknown } | undefined)?.message === "string",
          hasLines: typeof (first?.extra as { lines?: unknown } | undefined)?.lines === "string",
          hasMetadata: typeof (first?.extra as { metadata?: unknown } | undefined)?.metadata === "object",
        });
        saveRecorded("opengrep-findings.json", sanitizePlanted(artifact, plantedList()));
        expect(results.length, "opengrep must report the eval finding").toBeGreaterThanOrEqual(1);
        expect(typeof first?.check_id).toBe("string");
        expect(typeof first?.path).toBe("string");
      } else if (def.name === "gitleaks") {
        const parsed = tryParseJson(artifact);
        const records = Array.isArray(parsed) ? parsed as Record<string, unknown>[] : [];
        const ruleIds = records.map((r) => r["RuleID"]).filter((v): v is string => typeof v === "string").sort();
        const hasLineField = records.some((r) => "Line" in r);
        const absent = ![findings.stdout, findings.stderr, artifact].some((t) =>
          plantedList().some((v) => t.includes(v)));
        record(`check3 ${def.name}`, {
          ...base,
          records: records.length,
          ruleIds,
          hasLineField,
          plantedAbsentEverywhere: absent,
        });
        saveRecorded("gitleaks-findings.json", sanitizePlanted(artifact, plantedList()));
        expect(records.length, "gitleaks must report the planted keys").toBeGreaterThanOrEqual(5);
        for (const r of records) {
          expect(typeof r["RuleID"]).toBe("string");
          expect(typeof r["Description"]).toBe("string");
          expect(typeof r["File"]).toBe("string");
          expect(typeof r["StartLine"]).toBe("number");
          expect(typeof r["EndLine"]).toBe("number");
        }
        expect(hasLineField, "gitleaks 8.30 records carry no Line field (Match holds the redacted text)").toBe(false);
        expect(absent, "planted values must be absent from gitleaks stdout, stderr and report").toBe(true);
      } else {
        const parsed = tryParseJson(artifact) as {
          results?: { source?: unknown; packages?: { package?: unknown; groups?: { ids?: unknown }[] }[] }[];
        } | null;
        const results = parsed !== null && Array.isArray(parsed.results) ? parsed.results : [];
        const groups = results.flatMap((r) => (Array.isArray(r.packages) ? r.packages : []).flatMap((p) =>
          (Array.isArray(p.groups) ? p.groups : [])));
        const firstIds = groups.length > 0 && Array.isArray(groups[0]?.ids) ? groups[0]?.ids : [];
        record(`check3 ${def.name}`, {
          ...base,
          results: results.length,
          groups: groups.length,
          firstGroupIds: firstIds,
        });
        saveRecorded("osv-findings.json", sanitizePlanted(artifact, plantedList()));
        expect(results.length, "OSV must report the lodash lockfile").toBeGreaterThanOrEqual(1);
        expect(groups.length, "OSV must report advisory groups").toBeGreaterThanOrEqual(1);
        expect(noFindings.code, "OSV with no packages gives 128 (nothingToScan)").toBe(128);
        expect(findings.code, "OSV with vulnerabilities gives 1").toBe(1);
        expect(badArg.code, "OSV with a bad flag gives 127").toBe(127);
      }
    }
  });

  // -------------------------------------------------------------------------------------------
  // Check 4: gitleaks --redact (+ .gitleaks.toml beside a single-file target).
  // -------------------------------------------------------------------------------------------

  it("check 4: gitleaks --redact hides the planted keys; config beside a single-file target", { timeout: 300_000 }, async () => {
    const i = requireInstalled("gitleaks");
    if (!i) return;
    const env = scannerEnv(process.env, snap, { deadProxy: true });
    // Snapshot run over the problem fixture (five planted keys on keyword lines).
    const report = path.join(snap.out, "gitleaks-spike.json");
    const args = gitleaksArgs(path.join(snap.root, "empty"), report, snap.src, 120);
    const r = await runTool("gitleaks", args, { cwd: snap.work, env, timeoutMs: 120_000 });
    const reportText = existsSync(report) ? readFileSync(report, "utf8") : "<no report>";
    const parsed = tryParseJson(reportText);
    const records = Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
    const ruleIds = records
      .map((x) => x["RuleID"])
      .filter((v): v is string => typeof v === "string")
      .sort();
    const leaked = [r.stdout, r.stderr, reportText].some((t) => plantedList().some((v) => t.includes(v)));
    record("check4 snapshot", {
      code: r.code,
      reportExists: existsSync(report),
      findings: records.length,
      ruleIds,
      plantedAbsentEverywhere: !leaked,
      stdoutHead: sanitizePlanted(r.stdout.slice(0, 1000), plantedList()),
      stderrTail: sanitizePlanted(r.stderr.slice(-500), plantedList()),
    });
    saveRecorded("gitleaks-redact-report.json", sanitizePlanted(reportText === "<no report>" ? r.stdout : reportText, plantedList()));
    // STOP CONDITION for the redaction part.
    expect(records.length, "gitleaks must report every planted key").toBeGreaterThanOrEqual(5);
    expect(leaked, "gitleaks --redact must hide every planted value everywhere").toBe(false);

    // Single-file form is `dir` with the file as target: `detect --source <file>`
    // misreads a file target as a git repo and runs git inside it (observed: it fork/execs
    // git on the file path). Never use `detect` for in-place scans.
    const singleArgs = (target: string, out: string, withIgnoreAllow: boolean): string[] => [
      "dir",
      "--no-banner",
      "--no-color",
      "--log-level",
      "warn",
      "--redact=100",
      "--exit-code",
      "0",
      "--report-format",
      "json",
      "--report-path",
      out,
      "--max-target-megabytes",
      "2",
      ...(withIgnoreAllow ? ["--ignore-gitleaks-allow"] : []),
      "--gitleaks-ignore-path",
      path.join(snap.root, "empty"),
      "--",
      target,
    ];
    const runSingle = async (target: string, name: string, withIgnoreAllow: boolean): Promise<number> => {
      const out = path.join(snap.out, `gitleaks-single-${name}.json`);
      const run = await runTool("gitleaks", singleArgs(target, out, withIgnoreAllow), {
        cwd: snap.work,
        env,
        timeoutMs: 120_000,
      });
      const text = existsSync(out) ? readFileSync(out, "utf8") : "null";
      const got = tryParseJson(text);
      const count = Array.isArray(got) ? got.length : -1;
      const absent = ![run.stdout, run.stderr, text].some((t) => plantedList().some((v) => t.includes(v)));
      record(`check4 single-${name}`, { code: run.code, findings: count, plantedAbsent: absent });
      expect(absent, `planted value must stay out of single-file ${name} output`).toBe(true);
      return count;
    };
    // (a) Control: no config near the file -> the key is reported.
    const plainDir = path.join(spikeRoot, "secret-plain");
    mkdirSync(plainDir, { recursive: true });
    const plainFile = path.join(plainDir, "secret.env");
    writeFileSync(plainFile, `api_key = "${secrets.generic}"\n`);
    const plainCount = await runSingle(plainFile, "plain", true);
    // (b) A .gitleaks.toml beside the file, with the design's --ignore-gitleaks-allow.
    const configDir = path.join(spikeRoot, "secret-single");
    mkdirSync(configDir, { recursive: true });
    const secretFile = path.join(configDir, "secret.env");
    writeFileSync(secretFile, `api_key = "${secrets.generic}"\n`);
    const toml = `[allowlist]\ndescription = "spike: ignore the secret file"\npaths = ['''secret.env''']\n`;
    writeFileSync(path.join(configDir, ".gitleaks.toml"), toml);
    const sameDirCount = await runSingle(secretFile, "samedir", true);
    // (c) Same config, without --ignore-gitleaks-allow: is the config loaded at all?
    const sameDirNoFlag = await runSingle(secretFile, "samedir-noflag", false);
    // (d) The config one folder up.
    const parentDir = path.join(spikeRoot, "secret-parent");
    const childDir = path.join(parentDir, "child");
    mkdirSync(childDir, { recursive: true });
    const childFile = path.join(childDir, "secret.env");
    writeFileSync(childFile, `api_key = "${secrets.generic}"\n`);
    writeFileSync(path.join(parentDir, ".gitleaks.toml"), toml);
    const parentCount = await runSingle(childFile, "parentdir", true);
    // (e) A .gitleaksignore beside the file: --gitleaks-ignore-path <empty> must override it.
    const ignoreDir = path.join(spikeRoot, "secret-ignorefile");
    mkdirSync(ignoreDir, { recursive: true });
    const ignoreFile = path.join(ignoreDir, "secret.env");
    writeFileSync(ignoreFile, `api_key = "${secrets.generic}"\n`);
    writeFileSync(path.join(ignoreDir, ".gitleaksignore"), "secret.env\n");
    const ignoreCount = await runSingle(ignoreFile, "ignorefile", true);
    record("check4 single-file-config", {
      plainFindings: plainCount,
      sameDirFindings: sameDirCount,
      sameDirNoFlagFindings: sameDirNoFlag,
      parentDirFindings: parentCount,
      ignoreFileFindings: ignoreCount,
    });
    expect(plainCount, "single-file scan without config must report the key").toBeGreaterThanOrEqual(1);
    expect(ignoreCount, "--gitleaks-ignore-path <empty> must override a beside-target .gitleaksignore").toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------------------------
  // Check 5: OSV offline (not a stop condition when no local database exists).
  // -------------------------------------------------------------------------------------------

  it("check 5: OSV --offline without and with a local database, behind the dead proxy", { timeout: 300_000 }, async () => {
    const i = requireInstalled("osv");
    if (!i) return;
    // Without a database: point the DB dir at a fresh empty folder, so the staged
    // database (if any) cannot leak into this run.
    const emptyDb = path.join(spikeRoot, "empty-db");
    mkdirSync(emptyDb, { recursive: true });
    const noDbEnv = { ...scannerEnv(process.env, snap, { deadProxy: true }), OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: emptyDb };
    const offlineArgs = osvArgs(snap.src, "offline");
    const r = await runTool("osv-scanner", offlineArgs, { cwd: snap.work, env: noDbEnv, timeoutMs: 120_000 });
    const combined = `${r.stdout}\n${r.stderr}`;
    const noDbHints = ["database", "cache", "offline", "download", "lock"];
    const looksLikeMissingDb = noDbHints.some((h) => combined.toLowerCase().includes(h));
    const dbDir = noDbEnv["OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"] ?? "<unset>";
    let dbListing: string[] = [];
    try {
      if (typeof dbDir === "string" && existsSync(dbDir)) {
        const walk = (abs: string, rel: string): void => {
          for (const name of readdirSync(abs).sort()) {
            const r2 = rel ? `${rel}/${name}` : name;
            dbListing.push(r2);
            if (statSync(path.join(abs, name)).isDirectory()) walk(path.join(abs, name), r2);
          }
        };
        walk(dbDir, "");
      }
    } catch {
      dbListing = ["<unreadable>"];
    }
    record("check5 offline-no-db", {
      code: r.code,
      dbDir,
      dbListing: dbListing.slice(0, 20),
      recognisableMessage: looksLikeMissingDb,
      stdoutHead: sanitizePlanted(r.stdout.slice(0, 1000), plantedList()),
      stderrTail: sanitizePlanted(r.stderr.slice(-1000), plantedList()),
    });
    saveRecorded("osv-offline-no-db.json", sanitizePlanted(r.stdout, plantedList()));
    expect(r.code, "offline without a database fails recognisably").toBe(127);
    // With a database (`{dbdir}/osv-scalibr/npm/all.zip`, staged by the developer for the
    // spike in OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY; runner tests never download it).
    // The dead proxy proves no network is needed.
    const realDbDir = process.env["OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY"] ?? defaultOsvDbDir(process.env);
    const stagedDb = path.join(realDbDir, "osv-scalibr", "npm", "all.zip");
    if (!existsSync(stagedDb)) {
      record("check5 offline-with-db", { ran: false, reason: "no local database staged; not a stop condition" });
      return;
    }
    const withDbEnv = { ...scannerEnv(process.env, snap, { deadProxy: true }), OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: realDbDir };
    const r2 = await runTool("osv-scanner", offlineArgs, { cwd: snap.work, env: withDbEnv, timeoutMs: 180_000 });
    const parsed2 = tryParseJson(r2.stdout) as { results?: unknown[] } | null;
    const offlineResults = parsed2 !== null && Array.isArray(parsed2.results) ? parsed2.results.length : -1;
    record("check5 offline-with-db", {
      code: r2.code,
      results: offlineResults,
      stderrTail: r2.stderr.slice(-500),
    });
    saveRecorded("osv-offline.json", sanitizePlanted(r2.stdout, plantedList()));
    expect(offlineResults, "offline with a database reports the lodash advisories").toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------------------------
  // Check 6: Opengrep runs local rules only; dead proxy changes nothing.
  // -------------------------------------------------------------------------------------------

  it("check 6: Opengrep local rules give the same results behind the dead proxy", { timeout: 300_000 }, async () => {
    const i = requireInstalled("opengrep");
    if (!i) return;
    const packDir = SPIKE_PACK_DIR;
    const outPlain = path.join(snap.out, "opengrep-plain.json");
    const outDead = path.join(snap.out, "opengrep-dead.json");
    const plain = await runTool(
      "opengrep",
      opengrepArgs(packDir, outPlain, snap.src),
      { cwd: snap.work, env: scannerEnv(process.env, snap, { deadProxy: false }), timeoutMs: 120_000 },
    );
    const dead = await runTool(
      "opengrep",
      opengrepArgs(packDir, outDead, snap.src),
      { cwd: snap.work, env: scannerEnv(process.env, snap, { deadProxy: true }), timeoutMs: 120_000 },
    );
    const t1 = existsSync(outPlain) ? readFileSync(outPlain, "utf8") : plain.stdout;
    const t2 = existsSync(outDead) ? readFileSync(outDead, "utf8") : dead.stdout;
    const norm = (t: string): unknown => {
      try {
        const j = JSON.parse(t) as { results?: unknown[] };
        return (j.results ?? []).length;
      } catch {
        return `<unparsable ${t.length} bytes>`;
      }
    };
    record("check6", {
      plainCode: plain.code,
      deadCode: dead.code,
      plainFindings: norm(t1),
      deadFindings: norm(t2),
      same: t1 === t2,
    });
    saveRecorded("opengrep-local-rules.json", sanitizePlanted(t1, plantedList()));
    expect(t1 === t2, "dead proxy must not change Opengrep results").toBe(true);
  });

  // -------------------------------------------------------------------------------------------
  // Check 7: a 1-second timeout kills the Scanner's whole process tree (stop condition).
  // -------------------------------------------------------------------------------------------

  it("check 7: a 1-second timeout kills each Scanner process tree", { timeout: 600_000 }, async () => {
    // Workloads big enough that every Scanner exceeds 1 second (measured 2026-12-02 on
    // this machine: gitleaks ~0.9 s per 3k files, opengrep ~3.8 s per 3k, osv ~1.5 s
    // per 30 lockfiles — so 10k files plus 38 distinct lockfiles clears 1 s for all).
    const big = path.join(spikeRoot, "big-src");
    mkdirSync(big, { recursive: true });
    for (let n = 0; n < 10_000; n++) {
      writeFileSync(
        path.join(big, `file-${n}.js`),
        `function f${n}(userInput) {\n  eval(userInput);\n  const api_key_${n} = "${shaHex(`hades-ward-spike-big-${n}`)}";\n  // ${"x".repeat(60)} ${n}\n}\n`,
      );
    }
    const lockSpecs: [string, string[]][] = [
      ["lodash", Array.from({ length: 22 }, (_, k) => `4.17.${k}`)],
      ["underscore", Array.from({ length: 7 }, (_, k) => `1.13.${k + 1}`)],
      ["minimist", Array.from({ length: 9 }, (_, k) => `1.2.${k}`)],
    ];
    let mod = 0;
    for (const [pkg, versions] of lockSpecs) {
      for (const version of versions) {
        const d = path.join(big, `mod-${mod}`);
        mkdirSync(d, { recursive: true });
        writeFileSync(path.join(d, "package-lock.json"), JSON.stringify({
          name: `m${mod}`,
          version: "1.0.0",
          lockfileVersion: 3,
          packages: {
            "": { name: `m${mod}`, version: "1.0.0" },
            [`node_modules/${pkg}`]: { version, resolved: `https://registry.npmjs.org/${pkg}/-/${pkg}-${version}.tgz` },
          },
        }, null, 2));
        mod += 1;
      }
    }
    for (const def of SCANNERS) {
      const i = requireInstalled(def.name);
      if (!i) continue;
      const env = def.name === "osv" ? scanEnv(def) : scannerEnv(process.env, snap, { deadProxy: true });
      const r = await runTool(def.program, scanArgsFor(def.name, snap, 300, big), {
        cwd: snap.work,
        env,
        timeoutMs: 1000,
      });
      await new Promise((r2) => setTimeout(r2, 1000));
      const stillThere = await tasklistHas(def.image);
      record(`check7 ${def.name}`, {
        timedOut: r.timedOut,
        code: r.code,
        processLeft: stillThere,
      });
      // STOP CONDITION.
      expect(r.timedOut, `${def.name} run must hit the 1-second timeout`).toBe(true);
      expect(stillThere, `${def.name} process tree must be gone`).toBe(false);
    }
  });

  // -------------------------------------------------------------------------------------------
  // Check 8: every flag in the design argument lists is accepted.
  // -------------------------------------------------------------------------------------------

  it("check 8: every flag in the design argument lists is accepted", { timeout: 600_000 }, async () => {
    for (const def of SCANNERS) {
      const i = requireInstalled(def.name);
      const fullArgs = scanArgsFor(def.name, snap, 300);
      if (!i) {
        record(`check8 ${def.name}`, {
          tested: false,
          reason: "not installed",
          flags: fullArgs,
        });
        continue;
      }
      const env = scanEnv(def);
      // A bad flag fails fast; compare against the real run's stderr for "unknown flag" text.
      const r = await runTool(def.program, fullArgs, {
        cwd: snap.work,
        env,
        timeoutMs: 120_000,
      });
      const text = `${r.stdout}\n${r.stderr}`.toLowerCase();
      const rejected = ["unknown flag", "unknown option", "unrecognized", "invalid argument", "flag provided but not defined"]
        .filter((s) => text.includes(s));
      record(`check8 ${def.name}`, {
        code: r.code,
        rejected,
        stderrTail: r.stderr.slice(-800),
        flags: fullArgs,
      });
      // A rejected flag is recorded with its replacement and the design updated in this task;
      // it does not fail the spike run itself.
    }
  });

  // -------------------------------------------------------------------------------------------
  // Check 9: git hash-object --path on a CRLF checkout (always runs, no Scanner needed).
  // -------------------------------------------------------------------------------------------

  it("check 9: git hash-object --path on a CRLF checkout equals the ls-tree blob id", async () => {
    for (const [label, dir] of [["plain", repoDir], ["split-index", splitRepoDir]] as const) {
      // LF blob, then a CRLF working-tree checkout via core.autocrlf=true.
      const blob = gitSync(dir, "ls-tree", "HEAD", "--", "crlf.txt").trim().split(/\s+/)[2] ?? "";
      expect(blob).toMatch(/^[0-9a-f]{40}$/);
      gitSync(dir, "config", "core.autocrlf", "true");
      rmSync(path.join(dir, "crlf.txt"), { force: true });
      gitSync(dir, "checkout", "--", "crlf.txt");
      const bytes = readFileSync(path.join(dir, "crlf.txt"));
      const hasCrlf = bytes.includes(Buffer.from("\r\n"));
      const obs = await observeGitDir(dir, async () => {
        gitSync(dir, "hash-object", "--path=crlf.txt", "--", path.join(dir, "crlf.txt"));
      });
      const withPath = gitSync(dir, "hash-object", "--path=crlf.txt", "--", path.join(dir, "crlf.txt")).trim();
      // Without --path from another working folder (may differ: recorded, not asserted).
      const withoutPath = gitSync(spikeRoot, "hash-object", "--", path.join(dir, "crlf.txt")).trim();
      const result = {
        blob,
        withPath,
        matches: withPath === blob,
        withoutPathMatches: withoutPath === blob,
        workingTreeHasCrlf: hasCrlf,
        gitUnchangedExceptAllowance: obs.rest,
        allowedSharedIndexMtime: obs.allowed,
        lockEvents: obs.lockEvents,
        indexBytesSame: obs.indexBytesSame,
      };
      record(`check9 ${label}`, result);
      expect(hasCrlf, "working-tree file must have CRLF bytes").toBe(true);
      expect(withPath, "hash-object --path must equal the ls-tree blob id").toBe(blob);
      expect(obs.rest, ".git must be unchanged by hash-object").toEqual([]);
      expect(obs.lockEvents).toEqual([]);
      // Restore autocrlf=false so later checks see stable bytes.
      gitSync(dir, "config", "core.autocrlf", "false");
    }
  });

  it("check 9b: the split-index variant really is split", () => {
    const names = readdirSync(path.join(splitRepoDir, ".git")).filter((n) => n.startsWith("sharedindex."));
    record("check9b split-index files", names);
    expect(names.length).toBeGreaterThanOrEqual(1);
    const indexBytes = readFileSync(path.join(splitRepoDir, ".git", "index"));
    const pointed = names.some((n) => {
      const sha = n.slice("sharedindex.".length);
      return /^[0-9a-f]{40}$/.test(sha) && indexBytes.includes(Buffer.from(sha, "hex"));
    });
    expect(pointed).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Argument builders: the exact lists of design "Scanner arguments".
// ---------------------------------------------------------------------------------------------

function opengrepArgs(rulePackDir: string, output: string, src: string): string[] {
  const jobs = Math.min(4, Math.max(1, os.cpus().length));
  return [
    "scan",
    "--config",
    rulePackDir,
    "--json",
    "--output",
    output,
    "--disable-nosem",
    "--no-git-ignore",
    "--x-ignore-semgrepignore-files",
    "--timeout",
    "10",
    "--max-memory",
    "2000",
    "--max-target-bytes",
    "2000000",
    "--jobs",
    String(jobs),
    "--no-progress-bar",
    "--",
    src,
  ];
}

function gitleaksArgs(emptyDir: string, reportPath: string, target: string, timeoutS: number): string[] {
  return [
    "dir",
    "--no-banner",
    "--no-color",
    "--log-level",
    "warn",
    "--redact=100",
    "--exit-code",
    "0",
    "--report-format",
    "json",
    "--report-path",
    reportPath,
    "--max-target-megabytes",
    "2",
    "--ignore-gitleaks-allow",
    "--gitleaks-ignore-path",
    emptyDir,
    "--timeout",
    String(timeoutS),
    "--",
    target,
  ];
}

function osvArgs(src: string, mode: "online" | "offline"): string[] {
  return [
    "scan",
    "source",
    "--recursive",
    "--no-ignore",
    "--format",
    "json",
    ...(mode === "offline" ? ["--offline"] : []),
    "--",
    src,
  ];
}

function scanArgsFor(name: string, snap: Snapshot, timeoutS: number, src?: string): string[] {
  const target = src ?? snap.src;
  if (name === "opengrep") {
    // Always with a local --config: without one opengrep phones the registry and never
    // finishes behind the dead proxy (observed: 120 s timeout). Never run without --config.
    return opengrepArgs(SPIKE_PACK_DIR, path.join(snap.out, `opengrep-${Date.now()}.json`), target);
  }
  if (name === "gitleaks") {
    return gitleaksArgs(
      path.join(snap.root, "empty"),
      path.join(snap.out, `gitleaks-${Date.now()}.json`),
      target,
      timeoutS,
    );
  }
  return osvArgs(target, "online");
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The spike folder; recorded fixtures never keep it (it holds the user name and a temp id). */
let RECORD_ROOT = "";
const ROOT_PLACEHOLDER = "__HADES_SPIKE_ROOT__";
const ROOT_DOTTED_PLACEHOLDER = "__HADES_SPIKE_ROOT_DOTTED__";

/**
 * Replace every form of the spike folder path: backslashes, forward slashes, JSON-escaped
 * backslashes, and Opengrep's dotted `check_id` prefix (drive dropped, separators as dots).
 */
function stripSpikeRoot(text: string): string {
  if (!RECORD_ROOT) return text;
  const back = RECORD_ROOT;
  const fwd = back.replace(/\\/g, "/");
  const escaped = back.replace(/\\/g, "\\\\");
  const dotted = back.replace(/^[A-Za-z]:[\\/]/, "").replace(/[\\/]/g, ".");
  let out = text;
  for (const [from, to] of [
    [escaped, ROOT_PLACEHOLDER],
    [back, ROOT_PLACEHOLDER],
    [fwd, ROOT_PLACEHOLDER],
    [dotted, ROOT_DOTTED_PLACEHOLDER],
  ] as const) {
    // Windows paths compare case-insensitively; Scanners may change the drive-letter case.
    out = out.replace(new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), to);
  }
  return out;
}

/** Save sanitized Scanner output outside the repo checkout (task 1.2). */
function saveRecorded(name: string, text: string): void {
  // Outside the repository so spike cleanup/recording never touches fixture
  // files; promote to fixtures/ward/recorded only via an explicit separate step.
  const dest = process.env["HADES_SPIKE_RECORDED_DIR"]?.trim() !== "" ? process.env["HADES_SPIKE_RECORDED_DIR"]! : path.join(os.tmpdir(), "hades-spike-recorded");
  const dir = path.resolve(dest);
  mkdirSync(dir, { recursive: true });
  const clean = stripSpikeRoot(text);
  const user = path.basename(os.homedir());
  if (user.length >= 3 && clean.toLowerCase().includes(user.toLowerCase())) {
    throw new Error(`recorded fixture ${name} still holds the user name; extend stripSpikeRoot`);
  }
  writeFileSync(path.join(dir, name), clean);
}

/** Local rule pack dir shared by every opengrep run (it phones the registry without --config). */
let SPIKE_PACK_DIR = "";

/** Minimal original rule pack for the spike: one eval-call rule, CWE-95. */
function writeSpikeRulePack(parent: string): string {
  const packDir = path.join(parent, "local-rules");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(
    path.join(packDir, "spike-eval.yaml"),
    [
      "rules:",
      "  - id: hades-spike.eval-call",
      "    languages: [javascript, typescript]",
      "    severity: ERROR",
      "    message: spike rule matching eval calls",
      "    patterns:",
      "      - pattern: eval($ARG)",
      "    metadata:",
      "      cwe: [CWE-95]",
      "      author: hades-spike",
      "",
    ].join("\n"),
  );
  return packDir;
}
