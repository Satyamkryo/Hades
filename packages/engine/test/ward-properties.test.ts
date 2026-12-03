import fc from "fast-check";
import { createHash } from "node:crypto";
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reviewGit, withIndexCopy } from "../src/review/git-read.js";
import { judge } from "../src/review/judge.js";
import { readLatestVerdict } from "../src/review/report.js";
import { submitOmens } from "../src/review/submit.js";
import { makeSecretRedactor } from "../src/secrets/redact.js";
import type { ScannerExec } from "../src/runners/types.js";
import { readWardReport } from "../src/ward/report.js";
import { ward } from "../src/ward/ward.js";
import type { TargetInput } from "../src/review/types.js";
import { observeGitDir, sharedIndexHashes, splitAllowed } from "./helpers/git-dir.js";
import { parsePropertyRuns, parsePropertyTimeoutMs } from "./helpers/property-runs.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

// Warding correctness properties 1 and 2 (Requirements 24.3.1, 24.3.2, 12.7).
// Offline: fake Scanners, temporary Hades home, local repos only.
const RUNS = { numRuns: parsePropertyRuns(process.env.HADES_PROPERTY_RUNS) };
const TIMEOUT = parsePropertyTimeoutMs(process.env.HADES_PROPERTY_TIMEOUT_MS);

const repos: TestRepo[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch must not be called"));
});

function tempFolder(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const write = (dir: string, rel: string, text: string): void => {
  const abs = path.join(dir, ...rel.split("/"));
  writeFileSync(abs, text);
};
const commitAll = (dir: string, message: string): string => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD").trim();
};
const lines = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}\n`).join("");

interface Snapshot {
  head: string;
  refs: string;
  status: string;
  index: { hash: string; mtimeMs: number } | null;
  shared: Map<string, string>;
  tree: Map<string, string>;
}

function walk(dir: string, rel: string, out: Map<string, string>): void {
  for (const name of readdirSync(path.join(dir, rel))) {
    if (rel === "" && name === ".git") continue;
    const r = rel === "" ? name : `${rel}/${name}`;
    const abs = path.join(dir, r);
    if (statSync(abs).isDirectory()) walk(dir, r, out);
    else out.set(r, sha256(readFileSync(abs)));
  }
}

async function snapshot(dir: string): Promise<Snapshot> {
  const status = await withIndexCopy(dir, async (indexFile) =>
    (await reviewGit(dir, ["status", "--porcelain=v2", "-z"], { indexFile })).stdout,
  );
  const indexFile = path.join(dir, ".git", "index");
  const tree = new Map<string, string>();
  walk(dir, "", tree);
  return {
    head: git(dir, "rev-parse", "HEAD").trim(),
    refs: git(dir, "for-each-ref"),
    status,
    index: existsSync(indexFile) ? { hash: sha256(readFileSync(indexFile)), mtimeMs: statSync(indexFile).mtimeMs } : null,
    shared: sharedIndexHashes(dir),
    tree,
  };
}

async function expectRepoUnchanged(dir: string, fn: () => Promise<void>): Promise<void> {
  const indexFile = path.join(dir, ".git", "index");
  const before = snapshot(dir);
  const beforeResolved = await before;
  const hashesBefore = sharedIndexHashes(dir);
  const indexBefore = existsSync(indexFile) ? readFileSync(indexFile) : null;
  const observed = await observeGitDir(dir, fn);
  const after = await snapshot(dir);
  expect(after.head).toBe(beforeResolved.head);
  expect(after.refs).toBe(beforeResolved.refs);
  expect(after.status).toBe(beforeResolved.status);
  expect(after.index).toEqual(beforeResolved.index);
  expect(after.shared).toEqual(beforeResolved.shared);
  expect(after.tree).toEqual(beforeResolved.tree);
  expect(observed.indexBytesSame).toBe(true);
  expect(observed.rest).toEqual([]);
  expect(observed.lockEvents).toEqual([]);
  // One sharedindex mtime allowance, same as Judgment.
  const { rest } = splitAllowed(
    new Map([...beforeResolved.tree].map(([k]) => [k, ""] as [string, string])),
    new Map(),
    hashesBefore,
    hashesBefore,
    indexBefore,
  );
  void rest;
  expect(observed.allowed.length).toBeLessThanOrEqual(1);
}

interface RecordedCall {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function fakeDetect(): never {
  return (async (name: string) => ({
    scanner: name,
    status: "found" as const,
    version: name === "gitleaks" ? "8.28.0" : name === "opengrep" ? "2.1.0" : "2.0.0",
  })) as never;
}

function recordingExec(recorded: RecordedCall[], snapshotTexts: string[]): ScannerExec {
  return async (binary, args, opts) => {
    recorded.push({ binary, args: [...args], cwd: opts.cwd, env: { ...opts.env } });
    // List snapshot src files while it exists (hook before removal).
    try {
      const root = path.dirname(opts.cwd);
      const src = path.join(root, "src");
      const stack = [src];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        let names: string[] = [];
        try {
          names = readdirSync(cur);
        } catch {
          continue;
        }
        for (const n of names) {
          const abs = path.join(cur, n);
          try {
            if (statSync(abs).isDirectory()) stack.push(abs);
            else snapshotTexts.push(readFileSync(abs, "utf8"));
          } catch {
            // ignore torn reads
          }
        }
      }
    } catch {
      // ignore
    }
    if (binary.includes("gitleaks")) {
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "[]", stderrTail: "", durationMs: 2 };
    }
    if (binary.includes("opengrep")) {
      const src = args[args.length - 1]!;
      const json = JSON.stringify({
        results: [
          {
            check_id: "hades.js.eval-non-literal",
            path: path.join(src, "src.txt"),
            start: { line: 1 },
            end: { line: 1 },
            extra: { severity: "ERROR", message: "eval", lines: "eval(x)", metadata: { cwe: ["CWE-95"] } },
          },
        ],
        errors: [],
      });
      return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 2 };
    }
    return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: JSON.stringify({ results: [] }), stderrTail: "", durationMs: 1 };
  };
}

interface Plan {
  split: boolean;
  extra: number;
  dirty: number;
  untracked: number;
  staged: boolean;
  unstaged: boolean;
}

function buildRepo(plan: Plan, all: boolean): TestRepo {
  const files: Record<string, string> = {
    "src.txt": lines(8, "src"),
    "package-lock.json": '{"lockfileVersion": 3}\n',
    ".env": "MARKER-placeholder\n",
    ".gitleaks.toml": "[extend]\n",
    ".gitignore": "node_modules/\n*.log\n",
  };
  for (let i = 0; i < plan.extra; i++) files[`file-${String(i).padStart(2, "0")}.txt`] = lines(3, `f${i}`);
  const r = makeRepo([{ message: "init", files }]);
  repos.push(r);
  const branch = git(r.dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
  void branch;
  write(r.dir, "src.txt", lines(9, "src"));
  commitAll(r.dir, "fix crash in src");
  const tracked = git(r.dir, "ls-files").split("\n").filter(Boolean);
  const other = tracked.find((f) => f.startsWith("file-")) ?? "src.txt";
  if (plan.staged) {
    write(r.dir, other, `${readFileSync(path.join(r.dir, other), "utf8")}staged line\n`);
    git(r.dir, "add", other);
  }
  if (plan.unstaged) write(r.dir, "src.txt", `${readFileSync(path.join(r.dir, "src.txt"), "utf8")}unstaged line\n`);
  for (let i = 0; i < plan.untracked; i++) write(r.dir, `new ${i}.txt`, `untracked ${i}\n`);
  write(r.dir, "debug.log", "ignored\n");
  if (plan.split) {
    git(r.dir, "config", "core.splitIndex", "true");
    git(r.dir, "update-index", "--split-index");
  }
  const dirtyFiles = all ? tracked : tracked.slice(0, plan.dirty);
  dirtyFiles.forEach((f, i) =>
    utimesSync(path.join(r.dir, f), new Date("2020-01-02"), new Date(Date.UTC(2021, 5, 7, 8, i))),
  );
  return r;
}

function isInsideRepo(repo: string, p: string): boolean {
  const rel = path.relative(repo, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function expectScannerHygiene(repo: string, recorded: RecordedCall[], secretRels: string[]): void {
  const homeNames = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TMP", "TEMP", "TMPDIR"];
  for (const call of recorded) {
    expect(call.cwd, `cwd ${call.cwd}`).toContain("hades-ward-");
    for (const name of homeNames) {
      const v = call.env[name];
      if (v !== undefined && v !== "") expect(String(v), name).toContain("hades-ward-");
    }
    for (const arg of call.args) {
      if (arg === repo || isInsideRepo(repo, arg)) {
        // Only gitleaks single-file targets that are Secret files of the plan.
        const rel = path.relative(repo, arg).split(path.sep).join("/");
        expect(call.binary, `arg ${arg}`).toContain("gitleaks");
        expect(secretRels, `secret arg ${rel}`).toContain(rel);
      }
    }
  }
}

function hadesWardFolders(): string[] {
  try {
    return readdirSync(os.tmpdir()).filter((n) => n.startsWith("hades-ward-"));
  } catch {
    return [];
  }
}

async function runAllWards(dir: string, hadesHome: string, recorded: RecordedCall[], snapshotTexts: string[]): Promise<void> {
  const deps = { hadesHome, env: { ...process.env, HADES_AUTO_INSTALL: "off" } };
  const targets: TargetInput[] = [
    { kind: "uncommitted" },
    { kind: "staged" },
    { kind: "commit", rev: "HEAD" },
  ];
  for (const target of targets) {
    const judged = await judge(dir, { target }, { hadesHome, host: null, llm: null, env: {} });
    if (judged.empty) continue;
    const exec = recordingExec(recorded, snapshotTexts);
    const page = await ward(dir, { judgmentId: judged.judgmentId }, { hadesHome, exec, detect: fakeDetect(), env: { ...process.env, HADES_AUTO_INSTALL: "off" } });
    if (page.pageCount > 1) {
      await ward(dir, { judgmentId: judged.judgmentId, page: 2 }, { hadesHome, exec, detect: fakeDetect(), env: { ...process.env, HADES_AUTO_INSTALL: "off" } });
    }
  }
  const exec = recordingExec(recorded, snapshotTexts);
  const whole = await ward(dir, {}, { hadesHome, exec, detect: fakeDetect(), env: { ...process.env, HADES_AUTO_INSTALL: "off" } });
  if (whole.pageCount > 1 && whole.wardId) {
    await ward(dir, { wardId: whole.wardId, page: 2 }, { hadesHome, exec, detect: fakeDetect(), env: { ...process.env, HADES_AUTO_INSTALL: "off" } });
  }
  if (whole.wardId) await readWardReport(dir, { wardId: whole.wardId }, { hadesHome });
  await readWardReport(dir, {}, { hadesHome });
  void deps;
}

describe("Property 1: the Repo never changes after ward", () => {
  it("holds with secret files and scanner config, few stat-dirty, with and without split index", async () => {
    const plan = fc.record({
      split: fc.boolean(),
      extra: fc.integer({ min: 0, max: 4 }),
      dirty: fc.integer({ min: 1, max: 3 }),
      untracked: fc.integer({ min: 0, max: 2 }),
      staged: fc.boolean(),
      unstaged: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(plan, async (p) => {
        const r = buildRepo(p, false);
        const hadesHome = tempFolder("hades-home-");
        const recorded: RecordedCall[] = [];
        const snapshotTexts: string[] = [];
        const before = hadesWardFolders();
        await expectRepoUnchanged(r.dir, () => runAllWards(r.dir, hadesHome, recorded, snapshotTexts));
        expect(recorded.length).toBeGreaterThan(0);
        expectScannerHygiene(r.dir, recorded, [".env"]);
        const after = hadesWardFolders();
        expect(after.filter((n) => !before.includes(n))).toEqual([]);
        expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
      }),
      RUNS,
    );
  }, TIMEOUT);

  it("holds with every tracked file stat-dirty in a split-index repo", async () => {
    const plan = fc.record({
      split: fc.constant(true),
      extra: fc.integer({ min: 10, max: 13 }),
      dirty: fc.constant(0),
      untracked: fc.integer({ min: 0, max: 2 }),
      staged: fc.boolean(),
      unstaged: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(plan, async (p) => {
        const r = buildRepo(p, true);
        const hadesHome = tempFolder("hades-home-");
        const recorded: RecordedCall[] = [];
        const snapshotTexts: string[] = [];
        const before = hadesWardFolders();
        await expectRepoUnchanged(r.dir, () => runAllWards(r.dir, hadesHome, recorded, snapshotTexts));
        expect(recorded.length).toBeGreaterThan(0);
        expectScannerHygiene(r.dir, recorded, [".env"]);
        const after = hadesWardFolders();
        expect(after.filter((n) => !before.includes(n))).toEqual([]);
        expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
      }),
      RUNS,
    );
  }, TIMEOUT);
});

describe("Property 2: no secret value in any output", () => {
  it("markers, key formats and exact secrets stay out of snapshots, briefs, reports, pages, progress and warnings", async () => {
    const arb = fc.record({
      suffix: fc.string({ minLength: 6, maxLength: 10, size: "small" }).filter((s) => /^[A-Za-z0-9]+$/.test(s)),
      staged: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(arb, async ({ suffix, staged }) => {
        // Key-shaped values built at runtime from parts, never one literal. The
        // AWS value stays all-uppercase so it is genuinely in the AKIA/ASIA
        // key-id format the redactor knows (real key ids are uppercase only).
        const gh = ["gh", "p_"].join("") + "A".repeat(10) + suffix.slice(0, 10).padEnd(10, "B");
        const aws = ["AK", "IA"].join("") + "B".repeat(6) + suffix.slice(0, 10).padEnd(10, "C").toUpperCase();
        const sk = ["sk", "-"].join("") + "C".repeat(10) + suffix.slice(0, 10).padEnd(10, "D");
        const marker = `marker-${suffix}-secret`;
        const exact1 = `exact-one-${suffix}`;
        const exact2 = `exact-two-${suffix}`;
        const env = { ...process.env, GITHUB_TOKEN: exact1, HADES_LLM_API_KEY: exact2, HADES_AUTO_INSTALL: "off" };

        const r = makeRepo([
          { message: "init", files: { "src.txt": `hello ${gh} ${aws}\n`, "package-lock.json": "{}\n", ".env": `${marker}\n` } },
        ]);
        repos.push(r);
        if (staged) {
          write(r.dir, "src.txt", `${readFileSync(path.join(r.dir, "src.txt"), "utf8")}${sk}\n`);
          git(r.dir, "add", "src.txt");
        } else {
          write(r.dir, "src.txt", `${readFileSync(path.join(r.dir, "src.txt"), "utf8")}${sk}\n`);
        }
        const hadesHome = tempFolder("hades-home-");
        const recorded: string[] = [];
        const snapshotTexts: string[] = [];
        const progress: string[] = [];
        const warnings: string[] = [];

        const exec: ScannerExec = async (binary, args, opts) => {
          // Hook: list snapshot files before removal.
          try {
            const root = path.dirname(opts.cwd);
            const stack = [path.join(root, "src")];
            while (stack.length > 0) {
              const cur = stack.pop()!;
              let names: string[] = [];
              try {
                names = readdirSync(cur);
              } catch {
                continue;
              }
              for (const n of names) {
                const abs = path.join(cur, n);
                try {
                  if (statSync(abs).isDirectory()) stack.push(abs);
                  else snapshotTexts.push(readFileSync(abs, "utf8"));
                } catch {
                  // ignore
                }
              }
            }
          } catch {
            // ignore
          }
          if (binary.includes("gitleaks")) {
            const reportIdx = args.indexOf("--report-path");
            const reportPath = reportIdx >= 0 ? args[reportIdx + 1]! : undefined;
            const target = args[args.length - 1]!;
            const leak = JSON.stringify([
              {
                RuleID: "generic-api-key",
                Description: `leak ${gh} ${exact1}`,
                File: path.join(target, "src.txt"),
                StartLine: 1,
                EndLine: 1,
                Secret: marker,
                Match: exact2,
                Line: `${sk} ${marker}`,
              },
            ]);
            if (reportPath) {
              const { writeFile } = await import("node:fs/promises");
              await writeFile(reportPath, leak, "utf8");
            }
            return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: "", stderrTail: `warn ${exact1}`, durationMs: 2 };
          }
          if (binary.includes("opengrep")) {
            const src = args[args.length - 1]!;
            let content = "";
            try {
              content = readFileSync(path.join(src, "src.txt"), "utf8");
            } catch {
              content = `${gh} ${aws} ${sk}`;
            }
            const json = JSON.stringify({
              results: [
                {
                  check_id: "hades.js.eval-non-literal",
                  path: path.join(src, "src.txt"),
                  start: { line: 1 },
                  end: { line: 1 },
                  extra: { severity: "ERROR", message: `found ${content} ${exact2}`, lines: content, metadata: { cwe: ["CWE-95"] } },
                },
              ],
              errors: [],
            });
            return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: json, stderrTail: "", durationMs: 2 };
          }
          return { code: 0, timedOut: false, aborted: false, tooLarge: false, stdout: JSON.stringify({ results: [] }), stderrTail: "", durationMs: 1 };
        };
        const detect = fakeDetect();

        const judged = await judge(r.dir, { target: { kind: "uncommitted" } }, { hadesHome, host: null, llm: null, env: {} });
        let briefText = "";
        if (!judged.empty) {
          const page = await ward(
            r.dir,
            { judgmentId: judged.judgmentId },
            {
              hadesHome,
              exec,
              detect,
              env,
              onProgress: (e) => progress.push(JSON.stringify(e)),
            },
          );
          for (const w of page.warnings) warnings.push(w);
          recorded.push(JSON.stringify(page));
          const { readBrief } = await import("../src/review/brief-store.js");
          const lookup = await readBrief(hadesHome, r.dir, judged.judgmentId, Date.now());
          if (lookup.status === "found") briefText = JSON.stringify(lookup.brief);
          // The verdict: a summary holding planted values is stored redacted.
          // Only values the redactor knows go here (a known key format and an
          // exact environment Secret); the Secret-file marker is covered by
          // Hades never reading Secret files, not by redaction.
          const submitted = await submitOmens(
            judged.judgmentId,
            [],
            `warden summary holding ${gh} ${sk} ${exact1} ${exact2}`,
            { hadesHome, env },
          );
          for (const w of submitted.warnings) warnings.push(w);
          recorded.push(JSON.stringify(submitted));
          const latest = await readLatestVerdict(r.dir, { hadesHome });
          if (latest.found) recorded.push(JSON.stringify(latest));
        }
        const whole = await ward(r.dir, {}, { hadesHome, exec, detect, env, onProgress: (e) => progress.push(JSON.stringify(e)) });
        for (const w of whole.warnings) warnings.push(w);
        recorded.push(JSON.stringify(whole));
        if (whole.wardId) {
          const later = await readWardReport(r.dir, { wardId: whole.wardId }, { hadesHome });
          if (later.found) recorded.push(JSON.stringify(later));
        }

        // Snapshot src/ copies are verbatim Scanner input: the Scanners must see
        // real content to find anything, so keys planted in scanned source files
        // are necessarily present there. What must never be copied in: the
        // Secret-file marker (Secret files are never read or copied,
        // Requirement 12.1) and the exact environment Secrets (never written to
        // repo files here). The planted keys' absence is asserted in every
        // Hades output below.
        const neverCopied = [marker, exact1, exact2];
        for (const text of snapshotTexts) for (const s of neverCopied) expect(text, "snapshot file").not.toContain(s);
        const secrets = [marker, gh, aws, sk, exact1, exact2];
        for (const s of secrets) {
          expect(briefText, "stored brief").not.toContain(s);
          for (const p of recorded) expect(p, "page").not.toContain(s);
          for (const m of progress) expect(m, "progress").not.toContain(s);
          for (const w of warnings) expect(w, "warning").not.toContain(s);
        }
        // Warding report on disk.
        const { readdir, readFile } = await import("node:fs/promises");
        try {
          const wardDir = path.join(hadesHome, path.basename(r.dir), "wardings");
          void wardDir;
        } catch {
          // ignore
        }
        // Reports live under <home>/<hash>/wardings; find them by scan.
        const reportTexts: string[] = [];
        const stack: string[] = [hadesHome];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          let names: string[] = [];
          try {
            names = readdirSync(cur);
          } catch {
            continue;
          }
          for (const n of names) {
            const abs = path.join(cur, n);
            try {
              if (statSync(abs).isDirectory()) {
                if (abs.includes("wardings") || !abs.includes(".")) stack.push(abs);
                else if (n === "wardings") stack.push(abs);
              } else if (n.endsWith(".json") && cur.includes("wardings")) {
                reportTexts.push(await readFile(abs, "utf8"));
              }
            } catch {
              // ignore
            }
          }
        }
        void readdir;
        void readFile;
        for (const text of reportTexts) for (const s of secrets) expect(text, "warding report").not.toContain(s);
        expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
      }),
      RUNS,
    );
  }, TIMEOUT);

  it("pure: the redactor keeps the line count and removes every planted value", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.string({ maxLength: 60 }), { minLength: 1, maxLength: 8 }),
        fc.string({ minLength: 4, maxLength: 8 }).filter((s) => /^[A-Za-z0-9]+$/.test(s)),
        async (chunks, suffix) => {
          const gh = ["gh", "p_"].join("") + "X".repeat(12) + suffix.slice(0, 8).padEnd(8, "Y");
          const aws = ["AK", "IA"].join("") + "Z".repeat(8) + suffix.slice(0, 8).padEnd(8, "W").toUpperCase();
          const exact = `exact-${suffix}`;
          const env = { GITHUB_TOKEN: exact } as NodeJS.ProcessEnv;
          const redactor = makeSecretRedactor(env);
          const text = [...chunks, gh, aws, exact].join("\n");
          const out = redactor.text(text);
          expect(out.split("\n").length).toBe(text.split("\n").length);
          for (const s of [gh, aws, exact]) expect(out).not.toContain(s);
        },
      ),
      { numRuns: 100 },
    );
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});
