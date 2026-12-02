// Spike for the judgment spec (task 1): read-only git reads on Windows.
// Everything happens in the OS temp directory; nothing touches the repo or ~/.hades.
//
// Round 1 found that `git --no-optional-locks diff HEAD` rewrites `.git/index`. Round 2 checks the
// chosen fix: every read that touches the index or working tree runs with GIT_INDEX_FILE pointing
// at a COPY of `.git/index` in a `hades-judgment-index-*` folder in the OS temp directory. The copy
// is deleted in `finally`. A repo with no index runs without a copy.
//
// Round 2 found one effect the copy cannot avoid: in a split-index repo git updates the
// modification time of the `.git/sharedindex.<sha>` file the index points to whenever it reads that
// index (git-config, `splitIndex.sharedIndexExpire`). Round 3 (this file) allows exactly that and
// nothing else: same bytes, same size, only the mtime, and only for the file the index points to.
// Every other difference under `.git`, and any lock file ever created there, still fails.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  watch,
  writeFileSync,
} from "node:fs";
import type { FSWatcher } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { registerTemp } from "../../src/summon/temp-registry.js";
import { git, makeRepo, type TestRepo } from "../helpers/repo.js";

const execFileP = promisify(execFile);

const OLD = new Date("2020-01-02T03:04:05.000Z");
const NEW = new Date("2021-06-07T08:09:10.000Z");
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const repos: TestRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

/** Results go to a file (when HADES_SPIKE_RESULTS is set) so passing tests can be recorded too. */
function record(name: string, value: unknown): void {
  const out = process.env.HADES_SPIKE_RESULTS;
  const line = JSON.stringify({ name, value });
  if (out) appendFileSync(out, `${line}\n`);
  console.log("SPIKE", line);
}

// ---------------------------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------------------------

/**
 * Two tracked files, an ignored file, and untracked `with space.txt` and `café.txt`. `setup`
 * runs after those exist; the stat-dirty `utimes` on `tracked.txt` (content unchanged) is last.
 */
function fixture(setup?: (repo: TestRepo) => void): TestRepo {
  const repo = makeRepo([
    {
      message: "initial",
      files: {
        "tracked.txt": "one\ntwo\n",
        "other.txt": "alpha\n",
        ".gitignore": "node_modules/\nignored.log\n",
      },
    },
  ]);
  repos.push(repo);
  writeFileSync(path.join(repo.dir, "ignored.log"), "ignored\n");
  writeFileSync(path.join(repo.dir, "with space.txt"), "a\n");
  writeFileSync(path.join(repo.dir, "café.txt"), "b\n");
  setup?.(repo);
  // Content unchanged, modification time changed: git sees the file as stat-dirty.
  utimesSync(path.join(repo.dir, "tracked.txt"), OLD, NEW);
  return repo;
}

// ---------------------------------------------------------------------------------------------
// Observation helpers
// ---------------------------------------------------------------------------------------------

function indexState(dir: string): { hash: string; mtimeMs: number } {
  const file = path.join(dir, ".git", "index");
  return {
    hash: createHash("sha256").update(readFileSync(file)).digest("hex"),
    mtimeMs: statSync(file).mtimeMs,
  };
}

/** Every entry under `.git` (files and folders): relative path -> "size:mtimeMs". */
function listGit(dir: string): Map<string, string> {
  const root = path.join(dir, ".git");
  const out = new Map<string, string>();
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs)) {
      const a = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = statSync(a);
      out.set(r, `${st.isDirectory() ? "dir" : st.size}:${st.mtimeMs}`);
      if (st.isDirectory()) walk(a, r);
    }
  };
  walk(root, "");
  return out;
}

function diffListings(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of after) {
    if (!before.has(k)) out.push(`added ${k}`);
    else if (before.get(k) !== v) out.push(`changed ${k} (${before.get(k)} -> ${v})`);
  }
  for (const k of before.keys()) if (!after.has(k)) out.push(`removed ${k}`);
  return out.sort();
}

/**
 * Names of everything that happened under `.git` while `stop()` has not been called. Used to see
 * whether `index.lock` (or any `*.lock`) was ever created, even if it is gone by the end.
 * Reads run asynchronously so the watcher's events are delivered during the run.
 */
function watchGit(dir: string): { stop(): Promise<string[]> } {
  const events = new Set<string>();
  const w: FSWatcher = watch(path.join(dir, ".git"), { recursive: true }, (_type, name) => {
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

async function runGit(
  dir: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  // Never let the parent process's repository selection leak into the child: each command
  // targets the repository selected by `cwd`, with only the explicit overrides applied.
  const { GIT_DIR: _gitDir, GIT_WORK_TREE: _workTree, GIT_INDEX_FILE: _indexFile, ...inherited } = process.env;
  const { stdout } = await execFileP("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...inherited, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env },
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Run `fn` with GIT_INDEX_FILE set to a copy of `.git/index` in a new `hades-judgment-index-*`
 * folder. The folder is removed in `finally`. With no `.git/index`, `fn` runs without a copy.
 */
async function withIndexCopy<T>(
  dir: string,
  fn: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const real = path.join(dir, ".git", "index");
  if (!existsSync(real)) return fn({});
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hades-judgment-index-"));
  registerTemp(tmp);
  try {
    const copy = path.join(tmp, "index");
    copyFileSync(real, copy);
    return await fn({ GIT_INDEX_FILE: copy });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const FLAG = ["--no-optional-locks"];
const READS: string[][] = [
  ["diff", "--raw", "--numstat", "-p", "-z", "HEAD", "--"], // uncommitted diff
  ["diff", "--cached", "--raw", "--numstat", "-p", "-z", "HEAD", "--"], // staged diff
  ["status", "--porcelain=v2", "-z"],
  ["ls-files", "-z", "--others", "--exclude-standard"],
];

interface Observation {
  indexUnchanged: boolean;
  /** Differences under `.git` that are NOT the allowed split-index mtime change. */
  listingChanges: string[];
  /** The allowed change: mtime of the referenced sharedindex file, same bytes and size. */
  allowedChanges: string[];
  lockEvents: string[];
  gitEvents: string[];
  tempFolderGone: boolean;
}

/** sha256 of every `.git/sharedindex.*` file, by name. */
function sharedIndexHashes(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const root = path.join(dir, ".git");
  for (const name of readdirSync(root)) {
    if (name.startsWith("sharedindex.")) {
      out.set(name, createHash("sha256").update(readFileSync(path.join(root, name))).digest("hex"));
    }
  }
  return out;
}

/**
 * Split the differences into the one allowed kind and everything else. Allowed: the entry
 * `sharedindex.<sha>` exists before and after, has the same size and the same bytes, only its
 * mtime moved, AND the index points to it (the raw 20-byte id occurs in the index's link
 * extension). Anything else, including a new, removed or resized sharedindex file, is a failure.
 */
function splitAllowed(
  before: Map<string, string>,
  after: Map<string, string>,
  hashesBefore: Map<string, string>,
  hashesAfter: Map<string, string>,
  indexBytes: Buffer | null,
): { rest: string[]; allowed: string[] } {
  const rest: string[] = [];
  const allowed: string[] = [];
  for (const change of diffListings(before, after)) {
    const m = /^changed (sharedindex\.([0-9a-f]{40})) \((\S+) -> (\S+)\)$/.exec(change);
    const ok =
      m !== null &&
      indexBytes !== null &&
      indexBytes.includes(Buffer.from(m[2]!, "hex")) &&
      m[3]!.split(":")[0] === m[4]!.split(":")[0] && // same size
      hashesBefore.get(m[1]!) === hashesAfter.get(m[1]!); // same bytes
    (ok ? allowed : rest).push(change);
  }
  return { rest, allowed };
}

/** Run the reads (optionally with an index copy) and compare `.git` before and after. */
async function observe(
  repo: TestRepo,
  opts: { copy: boolean; prefix: string[]; allowSharedIndexMtime?: boolean },
): Promise<Observation> {
  const dir = repo.dir;
  const before = listGit(dir);
  const hashesBefore = sharedIndexHashes(dir);
  const indexBytesBefore = existsSync(path.join(dir, ".git", "index"))
    ? readFileSync(path.join(dir, ".git", "index"))
    : null;
  const idxBefore = existsSync(path.join(dir, ".git", "index")) ? indexState(dir) : null;
  const watcher = watchGit(dir);
  let tempSeen: string | undefined;
  const exec = async (env: Record<string, string>): Promise<void> => {
    if (env.GIT_INDEX_FILE) tempSeen = path.dirname(env.GIT_INDEX_FILE);
    for (const args of READS) await runGit(dir, [...opts.prefix, ...args], env);
  };
  let execError: unknown = null;
  let execOk = false;
  try {
    if (opts.copy) await withIndexCopy(dir, exec);
    else await exec({});
    execOk = true;
  } catch (error) {
    execError = error;
  }
  const events = await watcher.stop();
  if (!execOk) throw execError;
  const after = listGit(dir);
  const idxAfter = existsSync(path.join(dir, ".git", "index")) ? indexState(dir) : null;
  const split = opts.allowSharedIndexMtime
    ? splitAllowed(before, after, hashesBefore, sharedIndexHashes(dir), indexBytesBefore)
    : { rest: diffListings(before, after), allowed: [] as string[] };
  return {
    indexUnchanged: JSON.stringify(idxBefore) === JSON.stringify(idxAfter),
    listingChanges: split.rest,
    allowedChanges: split.allowed,
    lockEvents: events.filter((e) => e.endsWith(".lock")),
    gitEvents: events,
    tempFolderGone: tempSeen === undefined || !existsSync(tempSeen),
  };
}

function expectClean(o: Observation): void {
  expect(o.indexUnchanged).toBe(true);
  expect(o.listingChanges).toEqual([]);
  expect(o.lockEvents).toEqual([]);
  expect(o.tempFolderGone).toBe(true);
}

// ---------------------------------------------------------------------------------------------
// Setups
// ---------------------------------------------------------------------------------------------

const setups: Record<string, (repo: TestRepo) => void> = {
  plain: () => {},
  splitIndex: (repo) => {
    git(repo.dir, "config", "core.splitIndex", "true");
    git(repo.dir, "update-index", "--split-index");
  },
  untrackedCache: (repo) => {
    git(repo.dir, "config", "core.untrackedCache", "true");
    git(repo.dir, "update-index", "--untracked-cache");
    git(repo.dir, "status", "--porcelain"); // populate the cache in the index
  },
  "statDirty+staged": (repo) => {
    writeFileSync(path.join(repo.dir, "other.txt"), "alpha\nbeta\n");
    git(repo.dir, "add", "other.txt"); // a staged change; tracked.txt stays stat-dirty
  },
};

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe("judgment spike", () => {
  // Round 1, kept as a baseline: the reads on the real index, no copy. Recorded, not asserted.
  it("baseline (round 1): reads on the real index, per read, recorded", async () => {
    const repo = fixture();
    const perRead: Record<string, boolean> = {};
    for (const args of READS) {
      const before = indexState(repo.dir);
      await runGit(repo.dir, [...FLAG, ...args]);
      const after = indexState(repo.dir);
      perRead[args.join(" ")] = before.hash !== after.hash || before.mtimeMs !== after.mtimeMs;
    }
    record("baseline-flag-only: index changed by read", perRead);
  });

  describe("check 1: reads on an index copy leave .git untouched", () => {
    for (const [name, setup] of Object.entries(setups)) {
      if (name === "splitIndex") continue; // handled below: may need a fix
      it(`setup ${name}`, async () => {
        const repo = fixture(setup);
        const o = await observe(repo, { copy: true, prefix: FLAG });
        record(`check1 ${name}`, o);
        expectClean(o);
      });
    }

    // Passes when the only change under `.git` is the mtime of the sharedindex file the index
    // points to (same bytes, same size) and no lock is ever created. Anything else fails.
    it("setup splitIndex (only the referenced sharedindex mtime may change)", async () => {
      const repo = fixture(setups.splitIndex);
      const shared = readdirSync(path.join(repo.dir, ".git")).filter((n) =>
        n.startsWith("sharedindex."),
      );
      record("check1 splitIndex: sharedindex files in fixture", shared);
      expect(shared).toHaveLength(1); // the setup really produced a split index
      const o = await observe(repo, { copy: true, prefix: FLAG, allowSharedIndexMtime: true });
      record("check1 splitIndex", o);
      expectClean(o);
    });

    // Guards the allowance: it must not accept a different kind of change. A change to the
    // bytes, a resize, an unreferenced file, or a new or removed file is not allowed.
    it("the split-index allowance rejects anything but the exact mtime change", () => {
      const mk = (e: Record<string, string>): Map<string, string> => new Map(Object.entries(e));
      const sha = "a".repeat(40);
      const name = `sharedindex.${sha}`;
      const idx = Buffer.concat([Buffer.from("DIRC"), Buffer.from(sha, "hex")]);
      const h = (v: string): Map<string, string> => mk({ [name]: v });
      const run = (
        b: string,
        a: string,
        hb: string,
        ha: string,
        bytes: Buffer | null = idx,
      ): { rest: string[]; allowed: string[] } =>
        splitAllowed(mk({ [name]: b }), mk({ [name]: a }), h(hb), h(ha), bytes);
      expect(run("264:1", "264:2", "x", "x").allowed).toHaveLength(1); // mtime only: allowed
      expect(run("264:1", "264:2", "x", "y").rest).toHaveLength(1); // bytes changed
      expect(run("264:1", "300:2", "x", "x").rest).toHaveLength(1); // size changed
      expect(run("264:1", "264:2", "x", "x", Buffer.from("DIRC")).rest).toHaveLength(1); // unreferenced
      const added = splitAllowed(mk({}), mk({ [name]: "264:1" }), h("x"), h("x"), idx);
      expect(added.rest).toEqual([`added ${name}`]);
      const removed = splitAllowed(mk({ [name]: "264:1" }), mk({}), h("x"), h("x"), idx);
      expect(removed.rest).toEqual([`removed ${name}`]);
      const other = splitAllowed(mk({ HEAD: "5:1" }), mk({ HEAD: "5:2" }), h("x"), h("x"), idx);
      expect(other.rest).toHaveLength(1); // a non-sharedindex file changing is never allowed
    });
  });

  it("no index (no commits, nothing staged): reads run without a copy and create nothing", async () => {
    const repo = makeRepo([]);
    repos.push(repo);
    writeFileSync(path.join(repo.dir, "a.txt"), "x\n");
    expect(existsSync(path.join(repo.dir, ".git", "index"))).toBe(false);
    const before = listGit(repo.dir);
    const watcher = watchGit(repo.dir);
    let copyUsed = false;
    let readsError: unknown = null;
    let readsOk = false;
    try {
      await withIndexCopy(repo.dir, async (env) => {
        copyUsed = Boolean(env.GIT_INDEX_FILE);
        await runGit(repo.dir, [...FLAG, "status", "--porcelain=v2", "-z"], env);
        await runGit(repo.dir, [...FLAG, "ls-files", "-z", "--others", "--exclude-standard"], env);
        await runGit(
          repo.dir,
          [...FLAG, "diff", "--raw", "--numstat", "-p", "-z", EMPTY_TREE, "--"],
          env,
        );
      });
      readsOk = true;
    } catch (error) {
      readsError = error;
    }
    const events = await watcher.stop();
    if (!readsOk) throw readsError;
    const changes = diffListings(before, listGit(repo.dir));
    record("no-index", { copyUsed, changes, lockEvents: events.filter((e) => e.endsWith(".lock")) });
    expect(copyUsed).toBe(false);
    expect(existsSync(path.join(repo.dir, ".git", "index"))).toBe(false);
    expect(changes).toEqual([]);
    expect(events.filter((e) => e.endsWith(".lock"))).toEqual([]);
  });

  it("commit/range diff between two commits changes nothing in .git, without the copy", async () => {
    const repo = makeRepo([
      { message: "one", files: { "a.txt": "1\n", "b.txt": "x\n" } },
      { message: "two", files: { "a.txt": "1\n2\n" } },
    ]);
    repos.push(repo);
    utimesSync(path.join(repo.dir, "b.txt"), OLD, NEW); // stat-dirty working tree
    const [a, b] = repo.shas;
    const before = listGit(repo.dir);
    const idxBefore = indexState(repo.dir);
    const watcher = watchGit(repo.dir);
    let readsError: unknown = null;
    let readsOk = false;
    try {
      await runGit(repo.dir, [...FLAG, "diff", "--raw", "--numstat", "-p", "-z", a!, b!, "--"]);
      await runGit(repo.dir, [
        ...FLAG,
        "diff",
        "--raw",
        "--numstat",
        "-p",
        "-z",
        `${b!}^`,
        b!,
        "--",
      ]);
      readsOk = true;
    } catch (error) {
      readsError = error;
    }
    const events = await watcher.stop();
    if (!readsOk) throw readsError;
    const changes = diffListings(before, listGit(repo.dir));
    const idxSame = JSON.stringify(idxBefore) === JSON.stringify(indexState(repo.dir));
    record("commit-range", { idxSame, changes, lockEvents: events.filter((e) => e.endsWith(".lock")) });
    expect(idxSame).toBe(true);
    expect(changes).toEqual([]);
    expect(events.filter((e) => e.endsWith(".lock"))).toEqual([]);
  });

  // Check 2 and check 3 as in round 1 (check 2 recorded, check 3 asserted).
  it("check 2: without the flag, does the index change? (recorded, not asserted)", () => {
    const repo = fixture();
    const before = indexState(repo.dir);
    for (const args of READS.filter((a) => a[0] !== "diff" || a[1] !== "--cached")) {
      git(repo.dir, ...args);
    }
    const after = indexState(repo.dir);
    const changed = after.hash !== before.hash || after.mtimeMs !== before.mtimeMs;
    record("check2", { changed });
  });

  it("check 3: untracked listing is exact, sorted, UTF-8, without ignored files", async () => {
    const repo = fixture();
    const out = await withIndexCopy(repo.dir, (env) =>
      runGit(repo.dir, [...FLAG, "ls-files", "-z", "--others", "--exclude-standard"], env),
    );
    const list = out.split("\0").filter((s) => s.length > 0);
    record("check3", list);
    expect(list).toEqual(["café.txt", "with space.txt"]);
    expect(list).not.toContain("ignored.log");
  });
});
