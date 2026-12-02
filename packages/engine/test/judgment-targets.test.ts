import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitCallCount } from "../src/git/exec.js";
import { validateRepo } from "../src/repo/validate.js";
import { EMPTY_TREE } from "../src/review/git-read.js";
import { readTarget } from "../src/review/targets.js";
import { registerTemp } from "../src/summon/temp-registry.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const repos: TestRepo[] = [];
const temps: string[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

function repoWith(commits: Parameters<typeof makeRepo>[0]): TestRepo {
  const r = makeRepo(commits);
  repos.push(r);
  return r;
}

/** Add a local bare `origin`, push the current branch to it and set it as the Upstream. */
function pushToBareOrigin(r: TestRepo): string {
  const bare = mkdtempSync(path.join(os.tmpdir(), "hades-test-origin-"));
  registerTemp(bare);
  temps.push(bare);
  git(bare, "init", "-q", "--bare");
  const branch = git(r.dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
  git(r.dir, "remote", "add", "origin", bare);
  git(r.dir, "push", "-q", "-u", "origin", branch);
  return branch;
}

/** Count the git calls one `readTarget` makes. */
async function counted<T>(run: () => Promise<T>): Promise<{ value: T; calls: number }> {
  const before = gitCallCount();
  const value = await run();
  return { value, calls: gitCallCount() - before };
}

describe("readTarget: core", () => {
  it("uncommitted: tracked changes and untracked files, in 3 git calls", async () => {
    const r = repoWith([{ message: "init", files: { "a.txt": "one\n", "b.txt": "two\n" } }]);
    writeFileSync(path.join(r.dir, "a.txt"), "one\nchanged\n");
    writeFileSync(path.join(r.dir, "b.txt"), "two\nstaged\n");
    git(r.dir, "add", "b.txt");
    writeFileSync(path.join(r.dir, "new.txt"), "fresh\n");
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() => readTarget(repo, { kind: "uncommitted" }));
    expect(calls).toBe(3); // DIFF, UNTR, TREE(HEAD)

    expect(read.target).toEqual({ kind: "uncommitted", baseSide: r.shas[0], newSide: "working-tree" });
    expect(read.files.map((f) => f.path)).toEqual(["a.txt", "b.txt", "new.txt"]);
    const added = read.files.find((f) => f.path === "a.txt")!;
    expect(added.hunks[0]!.lines.some((l) => l.kind === "added" && l.text === "changed")).toBe(true);
    expect(read.files.find((f) => f.path === "new.txt")).toMatchObject({ status: "added", untracked: true });
    expect(read.treeFiles).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    expect(read.historyAt).toBe(r.shas[0]);
    expect(read.commits).toEqual([]);
    expect(read.empty).toBe(false);
  });

  it("staged: only the index against HEAD, in 2 git calls", async () => {
    const r = repoWith([{ message: "init", files: { "a.txt": "one\n", "b.txt": "two\n" } }]);
    writeFileSync(path.join(r.dir, "a.txt"), "one\nstaged\n");
    git(r.dir, "add", "a.txt");
    writeFileSync(path.join(r.dir, "b.txt"), "two\nnot staged\n");
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() => readTarget(repo, { kind: "staged" }));
    expect(calls).toBe(2); // DIFF --cached, TREE(HEAD)

    expect(read.target).toEqual({ kind: "staged", baseSide: r.shas[0], newSide: "index" });
    expect(read.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(read.historyAt).toBe(r.shas[0]);
    expect(read.empty).toBe(false);
  });

  it("commit: diffed against its parent, in 4 git calls", async () => {
    const r = repoWith([
      { message: "first", files: { "a.txt": "1\n" } },
      { message: "second", files: { "b.txt": "2\n" } },
    ]);
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() => readTarget(repo, { kind: "commit", rev: r.shas[1]! }));
    expect(calls).toBe(4); // R, LOG, DIFF, TREE

    expect(read.target).toEqual({ kind: "commit", baseSide: r.shas[0], newSide: r.shas[1] });
    expect(read.files.map((f) => f.path)).toEqual(["b.txt"]);
    expect(read.commits).toEqual([{ sha: r.shas[1], subject: "second" }]);
    expect(read.historyAt).toBe(r.shas[0]);
  });

  it("commit: a root commit is diffed against the empty tree, in 4 git calls", async () => {
    const r = repoWith([
      { message: "first", files: { "a.txt": "1\n" } },
      { message: "second", files: { "b.txt": "2\n" } },
    ]);
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() => readTarget(repo, { kind: "commit", rev: r.shas[0]! }));
    expect(calls).toBe(4);

    expect(read.target).toEqual({ kind: "commit", baseSide: EMPTY_TREE, newSide: r.shas[0] });
    expect(read.files.map((f) => f.path)).toContain("a.txt");
    expect(read.files.find((f) => f.path === "a.txt")!.status).toBe("added");
    expect(read.historyAt).toBeUndefined();
  });

  it("range: the diff between two commits and the commits in between, in 5 git calls", async () => {
    const r = repoWith([
      { message: "one", files: { "a.txt": "1\n" } },
      { message: "two", files: { "b.txt": "2\n" } },
      { message: "three", files: { "c.txt": "3\n" } },
    ]);
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() =>
      readTarget(repo, { kind: "range", from: r.shas[0]!, to: r.shas[2]! }),
    );
    expect(calls).toBe(5); // R, R, LOG, DIFF, TREE

    expect(read.target).toEqual({ kind: "range", baseSide: r.shas[0], newSide: r.shas[2] });
    expect(read.files.map((f) => f.path)).toEqual(["b.txt", "c.txt"]);
    expect(read.commits.map((c) => c.subject)).toEqual(["three", "two"]);
    expect(read.historyAt).toBe(r.shas[0]);
  });

  it("branch: with no base, the Default branch is found by DEF, in 6 git calls", async () => {
    const r = repoWith([{ message: "base", files: { "a.txt": "1\n" } }]);
    git(r.dir, "branch", "-M", "main");
    git(r.dir, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(r.dir, "f.txt"), "feature\n");
    git(r.dir, "add", "f.txt");
    git(r.dir, "commit", "-q", "-m", "feature work");
    const featureSha = git(r.dir, "rev-parse", "HEAD").trim();
    git(r.dir, "checkout", "-q", "main");
    writeFileSync(path.join(r.dir, "m.txt"), "main moved on\n");
    git(r.dir, "add", "m.txt");
    git(r.dir, "commit", "-q", "-m", "main work");
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() => readTarget(repo, { kind: "branch", branch: "feature" }));
    expect(calls).toBe(6); // R(branch), DEF, MB, LOG, DIFF, TREE

    // The Base side is the merge base, not the tip of main, so main's own change is not in the diff.
    expect(read.target).toEqual({ kind: "branch", baseSide: r.shas[0], newSide: featureSha, baseRef: "main" });
    expect(read.files.map((f) => f.path)).toEqual(["f.txt"]);
    expect(read.commits.map((c) => c.subject)).toEqual(["feature work"]);
    expect(read.historyAt).toBe(r.shas[0]);
  });

  it("unpushed with an Upstream: the local commits, in 6 git calls", async () => {
    const r = repoWith([{ message: "first", files: { "a.txt": "1\n" } }]);
    const branch = pushToBareOrigin(r);
    writeFileSync(path.join(r.dir, "a.txt"), "1\n2\n");
    git(r.dir, "commit", "-q", "-am", "second");
    writeFileSync(path.join(r.dir, "b.txt"), "b\n");
    git(r.dir, "add", "b.txt");
    git(r.dir, "commit", "-q", "-m", "third");
    const head = git(r.dir, "rev-parse", "HEAD").trim();
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() => readTarget(repo, { kind: "unpushed" }));
    expect(calls).toBe(6); // UP, R(upstream), MB, LOG, DIFF, TREE

    expect(read.target).toEqual({
      kind: "unpushed", baseSide: r.shas[0], newSide: head, baseRef: `origin/${branch}`,
    });
    expect(read.commits.map((c) => c.subject)).toEqual(["third", "second"]);
    expect(read.moreCommits).toBe(false);
    expect(read.files.map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
    expect(read.treeFiles).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    expect(read.historyAt).toBe(r.shas[0]);
    expect(read.empty).toBe(false);
  });

  it("pushed: the last `count` commits of the Upstream, in 4 git calls", async () => {
    const r = repoWith([
      { message: "c0", files: { "a.txt": "0\n" } },
      { message: "c1", files: { "b.txt": "1\n" } },
      { message: "c2", files: { "c.txt": "2\n" } },
      { message: "c3", files: { "d.txt": "3\n" } },
    ]);
    const branch = pushToBareOrigin(r);
    // A later local commit is not pushed, so it must not appear.
    writeFileSync(path.join(r.dir, "local.txt"), "local\n");
    git(r.dir, "add", "local.txt");
    git(r.dir, "commit", "-q", "-m", "local only");
    const repo = await validateRepo(r.dir);

    const { value: read, calls } = await counted(() => readTarget(repo, { kind: "pushed", count: 2 }));
    expect(calls).toBe(4); // UP, LOG, DIFF, TREE

    expect(read.target).toEqual({
      kind: "pushed", baseSide: r.shas[1], newSide: r.shas[3], baseRef: `origin/${branch}`,
    });
    expect(read.files.map((f) => f.path)).toEqual(["c.txt", "d.txt"]);
    expect(read.commits.map((c) => c.subject)).toEqual(["c3", "c2"]);
    expect(read.treeFiles).toContain("d.txt");
    expect(read.treeFiles).not.toContain("local.txt");
    expect(read.historyAt).toBe(r.shas[1]);
  });
});
