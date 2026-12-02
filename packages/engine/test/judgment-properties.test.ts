import fc from "fast-check";
import { createHash } from "node:crypto";
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GitHost, HostPullDetails } from "../src/hosts/types.js";
import { reviewGit, withIndexCopy } from "../src/review/git-read.js";
import { judge, type JudgeResult } from "../src/review/judge.js";
import { readLatestVerdict } from "../src/review/report.js";
import { submitOmens } from "../src/review/submit.js";
import type { TargetInput } from "../src/review/types.js";
import { createFakeHost } from "./helpers/fake-host.js";
import { answer, createFakeLlm } from "./helpers/fake-llm.js";
import { observeGitDir, sharedIndexHashes, splitAllowed } from "./helpers/git-dir.js";
import { parsePropertyRuns, parsePropertyTimeoutMs } from "./helpers/property-runs.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

// Judgment correctness properties 1 and 2 (requirements 21.5.1 and 21.5.2). Offline: fake host
// and fake LLM, a temporary Hades home, local repos only. 5 runs by default, 20 with
// HADES_PROPERTY_RUNS=20.
const RUNS = { numRuns: parsePropertyRuns(process.env.HADES_PROPERTY_RUNS) };
const TIMEOUT = parsePropertyTimeoutMs(process.env.HADES_PROPERTY_TIMEOUT_MS);

const repos: TestRepo[] = [];
const folders: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

function tempFolder(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const write = (dir: string, rel: string, text: string): void => writeFileSync(path.join(dir, rel), text);
const commitAll = (dir: string, message: string): string => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD").trim();
};
const lines = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}\n`).join("");

/**
 * A second local repository as `origin` (a bare clone), the current branch tracking it, and one
 * more local commit that is not pushed.
 */
function addOrigin(r: TestRepo, branch: string): void {
  const originDir = tempFolder("hades-test-origin-");
  git(r.dir, "clone", "-q", "--bare", r.dir, originDir);
  git(r.dir, "remote", "add", "origin", originDir);
  git(r.dir, "fetch", "-q", "origin");
  git(r.dir, "branch", `--set-upstream-to=origin/${branch}`, branch);
}

// ---------------------------------------------------------------------------------------------
// Property 1: the Repo never changes
// ---------------------------------------------------------------------------------------------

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

/**
 * HEAD, refs, `git status --porcelain=v2 -z` (taken with `--no-optional-locks` on an index copy,
 * so the snapshot itself changes nothing in the Repo), the index bytes and mtime, every
 * shared-index file's bytes, and every working-tree file's bytes.
 */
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

interface Plan {
  split: boolean;
  /** Extra tracked files besides the fixed ones. */
  extra: number;
  /** How many tracked files are stat-dirty in the few variant. */
  dirty: number;
  untracked: number;
  staged: boolean;
  unstaged: boolean;
}

interface Built {
  r: TestRepo;
  branch: string;
  firstSha: string;
  featureSha: string;
}

/**
 * Staged, unstaged, untracked, ignored and stat-dirty files, a `feature` branch, a branch with an
 * upstream and one commit not pushed, and a split index when planned. `all`: every tracked file is
 * stat-dirty (only `utimes`, content unchanged by it).
 */
function buildRepo(plan: Plan, all: boolean): Built {
  const files: Record<string, string> = { "src.txt": lines(8, "src"), ".gitignore": "node_modules/\n*.log\n" };
  for (let i = 0; i < plan.extra; i++) files[`file-${String(i).padStart(2, "0")}.txt`] = lines(3, `f${i}`);
  const r = makeRepo([{ message: "init", files }]);
  repos.push(r);
  const branch = git(r.dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
  const firstSha = r.shas[0]!;
  git(r.dir, "checkout", "-q", "-b", "feature");
  write(r.dir, "feature.txt", "feature\n");
  const featureSha = commitAll(r.dir, "add feature file");
  git(r.dir, "checkout", "-q", branch);
  write(r.dir, "src.txt", lines(9, "src"));
  commitAll(r.dir, "fix crash in src");
  addOrigin(r, branch);
  write(r.dir, "src.txt", lines(10, "src"));
  commitAll(r.dir, "local change, not pushed");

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
  // Stat-dirty: only the modification time changes.
  const dirtyFiles = all ? tracked : tracked.slice(0, plan.dirty);
  dirtyFiles.forEach((f, i) =>
    utimesSync(path.join(r.dir, f), new Date("2020-01-02"), new Date(Date.UTC(2021, 5, 7, 8, i))),
  );
  return { r, branch, firstSha, featureSha };
}

/** Run `fn` and require that nothing about the Repo changed, except the allowed shared-index mtime. */
async function expectRepoUnchanged(dir: string, fn: () => Promise<void>): Promise<void> {
  const before = await snapshot(dir);
  const observed = await observeGitDir(dir, fn);
  const after = await snapshot(dir);
  expect(after.head).toBe(before.head);
  expect(after.refs).toBe(before.refs);
  expect(after.status).toBe(before.status);
  expect(after.index).toEqual(before.index);
  expect(after.shared).toEqual(before.shared);
  expect(after.tree).toEqual(before.tree);
  expect(observed.indexBytesSame).toBe(true);
  expect(observed.rest).toEqual([]); // no new, removed, resized or changed entry under .git
  expect(observed.lockEvents).toEqual([]);
  expect(observed.allowed.length).toBeLessThanOrEqual(1); // at most the one shared index the index points to
}

function firstOmen(results: JudgeResult[], headSha: string): unknown[] {
  for (const result of results) {
    if (result.empty) continue;
    for (const file of result.files) {
      for (const hunk of file.hunks) {
        const line = hunk.lines.find((l) => l.kind === "added" && l.new !== undefined);
        if (line?.new !== undefined) {
          return [{
            file: file.path, lines: [line.new, line.new], severity: "nitpick", title: "Check this",
            explanation: "Why.", evidence: [{ kind: "commit", sha: headSha.slice(0, 10) }],
          }];
        }
      }
    }
  }
  return [];
}

/** What one property run did per Target kind: a non-empty Judgment, an accepted Omen, a found verdict. */
type Coverage = Map<string, { nonEmpty: number; accepted: number; reported: number }>;

async function runEveryTarget(built: Built, hadesHome: string, coverage: Coverage): Promise<void> {
  const dir = built.r.dir;
  const deps = { hadesHome, host: null, llm: null, env: {} };
  const head = git(dir, "rev-parse", "HEAD").trim();
  const targets: TargetInput[] = [
    { kind: "uncommitted" },
    { kind: "staged" },
    { kind: "commit", rev: "HEAD" },
    { kind: "range", from: built.firstSha, to: "HEAD" },
    { kind: "branch", branch: "feature", base: built.branch },
    { kind: "unpushed" },
    { kind: "pushed" },
  ];
  const results: JudgeResult[] = [];
  for (const target of targets) results.push(await judge(dir, { target }, deps));
  // Later pages need no git, and still must not change anything.
  for (const result of results) {
    if (!result.empty) await judge(dir, { judgmentId: result.judgmentId }, { hadesHome });
  }
  // submit_omens and judgment_report on every non-empty Judgment.
  for (const [i, result] of results.entries()) {
    if (result.empty) continue;
    const kind = targets[i]!.kind;
    const entry = coverage.get(kind) ?? { nonEmpty: 0, accepted: 0, reported: 0 };
    entry.nonEmpty++;
    const submitted = await submitOmens(result.judgmentId, firstOmen([result], head), "walkthrough", { hadesHome, env: {} });
    if (submitted.accepted.length > 0) entry.accepted++;
    if ((await readLatestVerdict(dir, { hadesHome })).found) entry.reported++;
    coverage.set(kind, entry);
  }
}

async function runPullRequest(built: Built, hadesHome: string): Promise<void> {
  const details: HostPullDetails = {
    number: 7, url: "https://github.com/octo/lib/pull/7", state: "open", draft: false,
    title: "Add feature", body: "body",
    base: { ref: built.branch, sha: built.firstSha }, head: { ref: "feature", sha: built.featureSha },
  };
  const host: GitHost = { ...createFakeHost().host, pull: () => Promise.resolve({ ok: true as const, data: details }) };
  const result = await judge(built.r.dir, { target: { kind: "pr", number: 7 } }, { hadesHome, host, llm: null, env: {} });
  if (!result.empty) await judge(built.r.dir, { judgmentId: result.judgmentId }, { hadesHome });
}

const NON_PR_KINDS = ["uncommitted", "staged", "commit", "range", "branch", "unpushed", "pushed"];

/** Across one property run, every Target kind but `pr` produced a real Judgment that was submitted to and reported. */
function expectCoverage(coverage: Coverage): void {
  for (const kind of NON_PR_KINDS) {
    expect(coverage.get(kind), `${kind} was never judged non-empty`).toMatchObject({});
    expect(coverage.get(kind)!.nonEmpty, `${kind}: non-empty Judgments`).toBeGreaterThan(0);
    expect(coverage.get(kind)!.accepted, `${kind}: submit_omens accepted an Omen`).toBeGreaterThan(0);
    expect(coverage.get(kind)!.reported, `${kind}: judgment_report found the verdict`).toBeGreaterThan(0);
  }
}

async function checkProperty1(plan: Plan, all: boolean, coverage: Coverage): Promise<void> {
  const built = buildRepo(plan, all);
  const hadesHome = tempFolder("hades-home-");
  if (plan.split) expect(readdirSync(path.join(built.r.dir, ".git")).some((n) => n.startsWith("sharedindex."))).toBe(true);
  await expectRepoUnchanged(built.r.dir, () => runEveryTarget(built, hadesHome, coverage));
  // The pull request Target needs a GitHub remote; the setting is part of the setup, not of the run.
  git(built.r.dir, "remote", "set-url", "origin", "https://github.com/octo/lib.git");
  await expectRepoUnchanged(built.r.dir, () => runPullRequest(built, hadesHome));
}

describe("Property 1: the Repo never changes", () => {
  it("holds for every Target kind with a few stat-dirty files, with and without a split index", async () => {
    const plan = fc.record({
      split: fc.boolean(),
      extra: fc.integer({ min: 0, max: 4 }),
      dirty: fc.integer({ min: 1, max: 3 }),
      untracked: fc.integer({ min: 0, max: 2 }),
      staged: fc.boolean(),
      unstaged: fc.boolean(),
    });
    const coverage: Coverage = new Map();
    let n = 0;
    // A staged edit in at least half the runs; commit and range always have a real change (the
    // fixed history), and the Judgments below must prove it.
    await fc.assert(fc.asyncProperty(plan, (p) => checkProperty1({ ...p, staged: p.staged || n++ % 2 === 0 }, false, coverage)), RUNS);
    expectCoverage(coverage);
  }, TIMEOUT);

  it("holds with at least 10 tracked files that are ALL stat-dirty in a split-index repo", async () => {
    const plan = fc.record({
      split: fc.constant(true),
      extra: fc.integer({ min: 10, max: 13 }),
      dirty: fc.constant(0),
      untracked: fc.integer({ min: 0, max: 2 }),
      staged: fc.boolean(),
      unstaged: fc.boolean(),
    });
    const coverage: Coverage = new Map();
    let n = 0;
    await fc.assert(fc.asyncProperty(plan, (p) => checkProperty1({ ...p, staged: p.staged || n++ % 2 === 0 }, true, coverage)), RUNS);
    expectCoverage(coverage);
  }, TIMEOUT);

  it("the shared-index allowance accepts only an unchanged file whose mtime moved", () => {
    const id = "ab".repeat(20);
    const name = `sharedindex.${id}`;
    const index = Buffer.concat([Buffer.from("DIRC"), Buffer.from(id, "hex")]);
    const same = new Map([[name, "sha-1"]]);
    const run = (b: [string, string][], a: [string, string][], hb = same, ha = same, idx: Buffer | null = index) =>
      splitAllowed(new Map(b), new Map(a), hb, ha, idx);
    // Same size, same bytes, only the mtime moved, and the index points to it: allowed.
    expect(run([[name, "100:1"]], [[name, "100:2"]])).toEqual({ rest: [], allowed: [`changed ${name} (100:1 -> 100:2)`] });
    // Another size, other bytes, or a file the index does not point to: not allowed.
    expect(run([[name, "100:1"]], [[name, "101:2"]]).rest).toHaveLength(1);
    expect(run([[name, "100:1"]], [[name, "100:2"]], same, new Map([[name, "sha-2"]])).rest).toHaveLength(1);
    expect(run([[name, "100:1"]], [[name, "100:2"]], same, same, Buffer.from("DIRC")).rest).toHaveLength(1);
    // A new or removed shared index, or any other changed file: not allowed.
    expect(run([], [[name, "100:2"]]).rest).toEqual([`added ${name}`]);
    expect(run([[name, "100:1"]], []).rest).toEqual([`removed ${name}`]);
    expect(run([["index", "10:1"]], [["index", "10:2"]]).rest).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Property 2: no Secret-file content anywhere
// ---------------------------------------------------------------------------------------------

interface SecretPlan {
  marker: string;
  tracked: boolean;
  staged: boolean;
  untracked: boolean;
  renamed: boolean;
  regular: number;
}

function secretText(marker: string): string {
  return `API_KEY=${marker}\nOTHER=value-${marker}\n`;
}

function buildSecretRepo(plan: SecretPlan): TestRepo {
  const first: Record<string, string> = { "app.txt": lines(6, "app") };
  for (let i = 0; i < plan.regular; i++) first[`mod-${i}.txt`] = lines(3, `m${i}`);
  const r = makeRepo([{ message: "init", files: first }]);
  repos.push(r);
  const second: Record<string, string> = { "app.txt": lines(7, "app") };
  if (plan.tracked) second[".env"] = secretText(plan.marker);
  if (plan.renamed) second[".env.old"] = secretText(`${plan.marker}-renamed`);
  write(r.dir, "app.txt", second["app.txt"]!);
  if (plan.tracked) write(r.dir, ".env", second[".env"]!);
  if (plan.renamed) write(r.dir, ".env.old", second[".env.old"]!);
  commitAll(r.dir, "add config and fix crash");
  // A commit that touches a Secret file again, so `commit` and `range` Targets include it.
  write(r.dir, "app.txt", lines(8, "app"));
  if (plan.tracked) write(r.dir, ".env", `${secretText(plan.marker)}EXTRA=${plan.marker}\n`);
  commitAll(r.dir, "update config");
  // Working changes: a modified tracked Secret file, a staged new one, a staged rename, an untracked one.
  if (plan.tracked) write(r.dir, ".env", `${secretText(plan.marker)}WORKING=${plan.marker}\n`);
  if (plan.staged) {
    write(r.dir, "prod.pem", `-----BEGIN KEY-----\n${plan.marker}\n-----END KEY-----\n`);
    git(r.dir, "add", "prod.pem");
  }
  if (plan.renamed) git(r.dir, "mv", ".env.old", ".env.new");
  if (plan.untracked) write(r.dir, "credentials.json", `{"token":"${plan.marker}"}\n`);
  write(r.dir, "app.txt", `${lines(8, "app")}working edit\n`);
  return r;
}

function filesUnder(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const abs = path.join(dir, name);
    if (statSync(abs).isDirectory()) filesUnder(abs, out);
    else out.push(abs);
  }
  return out;
}

async function checkProperty2(plan: SecretPlan): Promise<void> {
  const r = buildSecretRepo(plan);
  const hadesHome = tempFolder("hades-home-");
  const llm = createFakeLlm(answer(false));
  const deps = { hadesHome, host: null, llm, env: {} };
  const head = git(r.dir, "rev-parse", "HEAD").trim();
  const results: JudgeResult[] = [];
  const outputs: unknown[] = [];
  const inputs = [
    { target: { kind: "uncommitted" as const } },
    { target: { kind: "staged" as const } },
    { target: { kind: "commit" as const, rev: "HEAD" } },
    { target: { kind: "range" as const, from: r.shas[0]!, to: "HEAD" } },
    { target: { kind: "uncommitted" as const }, files: [".env", "prod.pem", "credentials.json", ".env.new"] },
  ];
  for (const input of inputs) results.push(await judge(r.dir, input, deps));
  for (const result of results) {
    if (!result.empty) outputs.push(await judge(r.dir, { judgmentId: result.judgmentId }, { hadesHome }));
  }
  // An Omen on a Secret file is rejected; one on a regular file is accepted.
  for (const result of results) {
    if (result.empty) continue;
    outputs.push(
      await submitOmens(
        result.judgmentId,
        [{ file: ".env", lines: [1, 1], severity: "warning", title: "Secret", explanation: "Why." }, ...firstOmen([result], head)],
        "walkthrough",
        { hadesHome, env: {} },
      ),
    );
  }
  outputs.push(await readLatestVerdict(r.dir, { hadesHome }));
  outputs.push(...results);

  const marker = plan.marker;
  // Tool results and every captured LLM prompt.
  expect(JSON.stringify(outputs)).not.toContain(marker);
  for (const call of llm.calls) {
    expect(call.system).not.toContain(marker);
    expect(call.user).not.toContain(marker);
  }
  // Pages, the Stored briefs, the verdict file and every cache row: every file under the Hades home.
  for (const file of filesUnder(hadesHome)) expect(readFileSync(file).includes(marker), file).toBe(false);
}

describe("Property 2: no Secret-file content anywhere", () => {
  it("keeps a unique marker out of pages, briefs, verdicts, cache rows, prompts and results", async () => {
    const plan = fc.record({
      marker: fc.integer({ min: 100_000, max: 999_999_999 }).map((n) => `SECRETMARKER${n}XQ`),
      tracked: fc.boolean(),
      staged: fc.boolean(),
      untracked: fc.boolean(),
      renamed: fc.boolean(),
      regular: fc.integer({ min: 0, max: 3 }),
    });
    await fc.assert(fc.asyncProperty(plan, checkProperty2), RUNS);
  }, TIMEOUT);
});
