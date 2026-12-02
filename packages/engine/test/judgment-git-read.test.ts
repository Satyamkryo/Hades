import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HadesAbortError } from "../src/errors.js";
import { INDEX_COPY_PREFIX } from "../src/git/exec.js";
import { EMPTY_TREE, indexPathOf, reviewGit, withIndexCopy } from "../src/review/git-read.js";
import { leakedTemps } from "../src/summon/temp-registry.js";
import { observeGitDir } from "./helpers/git-dir.js";
import { git, makeRepo, type CommitSpec, type TestRepo } from "./helpers/repo.js";

// Wrap `runGit` so a test can read the exact arguments `reviewGit` passes.
vi.mock("../src/git/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/git/exec.js")>();
  return { ...actual, runGit: vi.fn(actual.runGit) };
});

const repos: TestRepo[] = [];
const extraDirs: string[] = [];

afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const d of extraDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(
  commits: CommitSpec[] = [{ message: "init", files: { "a.txt": "a\n", "b.txt": "b\n" } }],
): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  return r;
}

function indexFolders(): string[] {
  return readdirSync(tmpdir()).filter((n) => n.startsWith(INDEX_COPY_PREFIX));
}

function sha(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

describe("reviewGit", () => {
  it("passes the optional-locks flag and unquoted paths before the arguments", async () => {
    const { runGit } = await import("../src/git/exec.js");
    const r = repo();
    const result = await reviewGit(r.dir, ["rev-parse", "HEAD"]);
    expect(result.stdout.trim()).toBe(r.shas[0]);
    const call = vi.mocked(runGit).mock.calls.at(-1)!;
    expect(call[0]).toBe(r.dir);
    expect(call[1]).toEqual(["--no-optional-locks", "-c", "core.quotePath=false", "rev-parse", "HEAD"]);
  });

  it("forwards allowFail, input, signal and indexFile options unchanged", async () => {
    const { runGit } = await import("../src/git/exec.js");
    const r = repo();
    const controller = new AbortController();
    await reviewGit(r.dir, ["cat-file", "--batch-check"], {
      allowFail: true,
      input: `${r.shas[0]}\n`,
      signal: controller.signal,
    });
    expect(vi.mocked(runGit).mock.calls.at(-1)![2]).toEqual({
      allowFail: true,
      input: `${r.shas[0]}\n`,
      signal: controller.signal,
    });
  });

  it("exports the SHA-1 empty tree, which git knows without any object", async () => {
    const r = repo();
    expect((await reviewGit(r.dir, ["rev-parse", EMPTY_TREE])).stdout.trim()).toBe(EMPTY_TREE);
  });

  it("keeps the Repo index unchanged for a stat-dirty file when run on an index copy", async () => {
    const r = repo();
    utimesSync(path.join(r.dir, "a.txt"), new Date("2020-01-02"), new Date("2021-06-07"));
    const real = path.join(r.dir, ".git", "index");
    const before = { hash: sha(real), mtimeMs: statSync(real).mtimeMs };
    const out = await withIndexCopy(r.dir, (indexFile) =>
      reviewGit(r.dir, ["diff", "--raw", "--numstat", "-p", "-z", "HEAD", "--"], { indexFile }),
    );
    expect(out.code).toBe(0);
    expect({ hash: sha(real), mtimeMs: statSync(real).mtimeMs }).toEqual(before);
  });
});

describe("uncommitted reads in a split-index repo where every tracked file is stat-dirty", () => {
  it("change nothing under .git except the referenced sharedindex mtime", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 12; i++) files[`file-${String(i).padStart(2, "0")}.txt`] = `line ${i}\n`;
    const r = repo([{ message: "init", files }]);
    git(r.dir, "config", "core.splitIndex", "true");
    git(r.dir, "update-index", "--split-index");
    // Untracked files too, so the untracked listing has something to list.
    writeFileSync(path.join(r.dir, "new one.txt"), "n\n");
    // Every tracked file stat-dirty: only the modification time changes, never the content.
    const tracked = git(r.dir, "ls-files").split("\n").filter(Boolean);
    expect(tracked.length).toBeGreaterThanOrEqual(10);
    tracked.forEach((f, i) =>
      utimesSync(path.join(r.dir, f), new Date("2020-01-02"), new Date(Date.UTC(2021, 5, 7, 8, i))),
    );
    const shared = readdirSync(path.join(r.dir, ".git")).filter((n) => n.startsWith("sharedindex."));
    expect(shared).toHaveLength(1); // the setup really produced a split index

    const outputs: string[] = [];
    const o = await observeGitDir(r.dir, async () => {
      await withIndexCopy(r.dir, async (indexFile) => {
        expect(indexFile).toBeDefined();
        outputs.push(
          (await reviewGit(r.dir, ["diff", "--raw", "--numstat", "-p", "-z", "HEAD", "--"], { indexFile })).stdout,
          (await reviewGit(r.dir, ["status", "--porcelain=v2", "-z"], { indexFile })).stdout,
          (await reviewGit(r.dir, ["ls-files", "-z", "--others", "--exclude-standard"], { indexFile })).stdout,
        );
      });
    });

    // The reads worked: no content change, one untracked file.
    expect(outputs[0]).toBe("");
    expect(outputs[2]).toBe("new one.txt\0");
    // The pass condition of the spike's split-index setup.
    expect(o.indexBytesSame).toBe(true);
    expect(o.rest).toEqual([]); // no new file, no other change, no resize
    expect(o.lockEvents).toEqual([]);
    expect(o.allowed.length).toBeLessThanOrEqual(1);
    expect(readdirSync(path.join(r.dir, ".git")).filter((n) => n.startsWith("sharedindex."))).toEqual(shared);
  });
});

describe("withIndexCopy", () => {
  it("gives fn a byte-identical copy in a new hades-judgment-index-* folder in the temp dir", async () => {
    const r = repo();
    const real = path.join(r.dir, ".git", "index");
    let seen = "";
    await withIndexCopy(r.dir, async (indexFile) => {
      expect(indexFile).toBeDefined();
      seen = indexFile!;
      const folder = path.dirname(seen);
      expect(path.dirname(folder).toLowerCase()).toBe(path.resolve(tmpdir()).toLowerCase());
      expect(path.basename(folder).startsWith(INDEX_COPY_PREFIX)).toBe(true);
      expect(path.basename(seen)).toBe("index");
      expect(readFileSync(indexFile!).equals(readFileSync(real))).toBe(true);
      expect(leakedTemps()).toContain(folder); // registered with the temp-leak check
    });
    expect(existsSync(path.dirname(seen))).toBe(false);
  });

  it("returns fn's value and removes the folder after success, error and abort", async () => {
    const r = repo();
    const before = indexFolders();
    let folder = "";
    expect(
      await withIndexCopy(r.dir, async (f) => {
        folder = path.dirname(f!);
        return 42;
      }),
    ).toBe(42);
    expect(existsSync(folder)).toBe(false);

    await expect(
      withIndexCopy(r.dir, async (f) => {
        folder = path.dirname(f!);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(folder)).toBe(false);

    const controller = new AbortController();
    await expect(
      withIndexCopy(r.dir, async (f) => {
        folder = path.dirname(f!);
        controller.abort();
        throw new HadesAbortError();
      }),
    ).rejects.toBeInstanceOf(HadesAbortError);
    expect(existsSync(folder)).toBe(false);
    expect(indexFolders()).toEqual(before);
    expect(leakedTemps().filter((p) => path.basename(p).startsWith(INDEX_COPY_PREFIX))).toEqual([]);
  });

  it("does not touch the Repo index when it only copies it", async () => {
    const r = repo();
    const real = path.join(r.dir, ".git", "index");
    const before = { hash: sha(real), mtimeMs: statSync(real).mtimeMs };
    await withIndexCopy(r.dir, async () => undefined);
    expect({ hash: sha(real), mtimeMs: statSync(real).mtimeMs }).toEqual(before);
  });

  it("uses a private nonexistent index when there are no commits and no index", async () => {
    const r = repo([]);
    expect(existsSync(path.join(r.dir, ".git", "index"))).toBe(false);
    const before = indexFolders();
    let received: string | undefined = "unset";
    await withIndexCopy(r.dir, async (f) => {
      received = f;
      expect(f).toBeDefined();
      expect(path.basename(f!)).toBe("index");
      expect(path.basename(path.dirname(f!)).startsWith(INDEX_COPY_PREFIX)).toBe(true);
      expect(existsSync(f!)).toBe(false);
    });
    expect(received).toBeDefined();
    expect(existsSync(path.join(r.dir, ".git", "index"))).toBe(false);
    expect(indexFolders()).toEqual(before);
  });

  it("uses a private nonexistent index for a repo with commits but no index file", async () => {
    const r = repo();
    rmSync(path.join(r.dir, ".git", "index"));
    let received: string | undefined = "unset";
    await withIndexCopy(r.dir, async (f) => {
      received = f;
      expect(f).toBeDefined();
      expect(existsSync(f!)).toBe(false);
    });
    expect(received).toBeDefined();
    expect(existsSync(path.join(r.dir, ".git", "index"))).toBe(false);
  });
});

describe("indexPathOf", () => {
  it("is .git/index for a .git directory", () => {
    const r = repo();
    expect(indexPathOf(r.dir)).toBe(path.join(r.dir, ".git", "index"));
  });

  it("follows an absolute gitdir: in a .git file", () => {
    const folder = path.join(tmpdir(), `hades-test-gitfile-${process.pid}-a`);
    extraDirs.push(folder);
    const real = path.join(folder, "real-gitdir");
    mkdirSync(real, { recursive: true });
    writeFileSync(path.join(real, "index"), "x");
    mkdirSync(path.join(folder, "work"));
    writeFileSync(path.join(folder, "work", ".git"), `gitdir: ${real}\n`);
    expect(indexPathOf(path.join(folder, "work"))).toBe(path.join(real, "index"));
  });

  it("resolves a relative gitdir: against the folder holding the .git file", () => {
    const folder = path.join(tmpdir(), `hades-test-gitfile-${process.pid}-b`);
    extraDirs.push(folder);
    mkdirSync(path.join(folder, "modules", "sub"), { recursive: true });
    writeFileSync(path.join(folder, "modules", "sub", "index"), "x");
    mkdirSync(path.join(folder, "work", "sub"), { recursive: true });
    writeFileSync(path.join(folder, "work", "sub", ".git"), "gitdir: ../../modules/sub\r\n");
    // The test process's own cwd is elsewhere, so only the .git file's folder can make this work.
    expect(indexPathOf(path.join(folder, "work", "sub"))).toBe(
      path.join(folder, "modules", "sub", "index"),
    );
  });

  it("is undefined for a .git file without a gitdir: line, or with a missing index", () => {
    const folder = path.join(tmpdir(), `hades-test-gitfile-${process.pid}-c`);
    extraDirs.push(folder);
    mkdirSync(path.join(folder, "w1"), { recursive: true });
    mkdirSync(path.join(folder, "w2"), { recursive: true });
    writeFileSync(path.join(folder, "w1", ".git"), "not a gitdir line\n");
    writeFileSync(path.join(folder, "w2", ".git"), `gitdir: ${path.join(folder, "nowhere")}\n`);
    expect(indexPathOf(path.join(folder, "w1"))).toBeUndefined();
    expect(indexPathOf(path.join(folder, "w2"))).toBeUndefined();
    expect(indexPathOf(path.join(folder, "no-such-folder"))).toBeUndefined();
  });

  it("uses a linked worktree's own index, not the main one", async () => {
    const main = repo();
    const linked = path.join(tmpdir(), `hades-test-linked-${process.pid}`);
    extraDirs.push(linked);
    git(main.dir, "worktree", "add", "-q", "-b", "side", linked);
    // Make the two indexes differ: stage a new file in the linked worktree only.
    writeFileSync(path.join(linked, "c.txt"), "c\n");
    git(linked, "add", "c.txt");

    const mainIndex = path.join(main.dir, ".git", "index");
    const found = indexPathOf(linked)!;
    expect(found).toBeDefined();
    expect(found.replace(/\\/g, "/").toLowerCase()).toMatch(/\.git\/worktrees\/[^/]+\/index$/);
    expect(found.toLowerCase()).not.toBe(mainIndex.toLowerCase());

    await withIndexCopy(linked, async (copy) => {
      expect(readFileSync(copy!).equals(readFileSync(found))).toBe(true);
      expect(readFileSync(copy!).equals(readFileSync(mainIndex))).toBe(false);
    });
    git(main.dir, "worktree", "remove", "--force", linked);
  });
});

describe("source scan of src/review", () => {
  const dir = path.resolve(import.meta.dirname, "..", "src", "review");
  const files = readdirSync(dir).filter((n) => n.endsWith(".ts"));
  const allowed = new Set([
    "diff",
    "log",
    "merge-base",
    "for-each-ref",
    "rev-parse",
    "ls-files",
    "ls-tree",
    "cat-file",
  ]);
  const forbidden = new Set([
    "add",
    "stash",
    "checkout",
    "reset",
    "update-index",
    "fetch",
    "worktree",
    "config",
    "apply",
    "clean",
    "gc",
    "pull",
    "push",
    "restore",
    "switch",
    "rm",
    "mv",
  ]);
  // Not scanned as subcommands: "commit" and "branch" are Target kind names (`types.ts` and later
  // files). The allowlist check on `reviewGit` arguments above still catches a `commit` call.

  it("calls git only through reviewGit, with read subcommands", () => {
    expect(files).toContain("git-read.ts");
    for (const file of files) {
      const text = readFileSync(path.join(dir, file), "utf8");
      if (file !== "git-read.ts") {
        expect(text, `${file} must not run git itself`).not.toMatch(/\brunGit\s*\(|execFile|spawn|child_process/);
      }
      const subcommands = [
        ...text.matchAll(/reviewGit\(\s*[^,()]+,\s*\[\s*(?:\.\.\.[^,\]]+,\s*)*"([^"]+)"/g),
      ].map((m) => m[1]!);
      for (const s of subcommands) expect(allowed, `${file}: ${s}`).toContain(s);
      const literals = [...text.matchAll(/"([a-z][a-z-]*)"/g)].map((m) => m[1]!);
      for (const l of literals) expect(forbidden.has(l), `${file}: "${l}"`).toBe(false);
    }
  });
});
