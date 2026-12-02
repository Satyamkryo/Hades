import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { askHistory } from "../src/ask/ask-history.js";
import { readCacheKey } from "../src/ask/git-reads.js";
import { openCache } from "../src/cache/store.js";
import { GitError, HadesConfigError } from "../src/errors.js";
import { gitCallCount } from "../src/git/exec.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

const COMMITS = 5;
let repo: TestRepo;
const homes: string[] = [];

beforeAll(() => {
  repo = makeRepo(
    Array.from({ length: COMMITS }, (_, i) => ({
      message: `change ${i}`,
      files: { "calc.c": `int add(int a, int b) {\n  return ${i};\n}\n` },
    })),
  );
}, 60_000);
afterAll(() => repo.cleanup());
afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop() as string, { recursive: true, force: true });
});

function makeHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hades-home-"));
  homes.push(dir);
  return dir;
}

const deps = (hadesHome: string) => ({ host: null, llm: null, hadesHome }) as const;

function isAncestorOrSame(candidate: string, of: string): boolean {
  try {
    git(repo.dir, "merge-base", "--is-ancestor", candidate, of);
    return true;
  } catch {
    return false;
  }
}

describe("askHistory at", () => {
  it("reads history as of `at`: headSha is `at` and no commit is newer than it", async () => {
    const at = repo.shas[2]!;
    const answer = await askHistory(repo.dir, "calc.c", { at }, deps(makeHome()));
    expect(answer.headSha).toBe(at);
    expect(answer.commits.map((c) => c.sha).sort()).toEqual(repo.shas.slice(0, 3).sort());
    expect(answer.commits.map((c) => c.sha)).not.toContain(repo.shas[3]);
    expect(answer.commits.map((c) => c.sha)).not.toContain(repo.shas[4]);
    for (const c of answer.commits) expect(isAncestorOrSame(c.sha, at)).toBe(true);
  });

  it("starts blame and symbol reads from `at` too", async () => {
    const at = repo.shas[1]!;
    const answer = await askHistory(
      repo.dir,
      "calc.c",
      { at, lines: [1, 3], symbol: "add" },
      deps(makeHome()),
    );
    expect(answer.headSha).toBe(at);
    expect(answer.blame.length).toBeGreaterThan(0);
    for (const r of answer.blame) expect(isAncestorOrSame(r.sha, at)).toBe(true);
    for (const c of answer.commits) expect(isAncestorOrSame(c.sha, at)).toBe(true);
    expect(answer.commits.map((c) => c.sha)).not.toContain(repo.shas[4]);
  });

  it("keys the cache by `at` the way it keys by HEAD, and the two never mix", async () => {
    const home = makeHome();
    const at = repo.shas[2]!;
    const head = repo.shas[COMMITS - 1]!;
    const key = (sha: string): string =>
      readCacheKey({ kind: "file-log", head: sha, file: "calc.c", maxCommits: 50, excerptChars: 4000 });
    const has = (sha: string): boolean => {
      const { cache } = openCache(repo.dir, { hadesHome: home });
      try {
        return cache.getRead(key(sha)) !== undefined;
      } finally {
        cache.close();
      }
    };

    expect(has(at)).toBe(false);
    const first = gitCallCount();
    await askHistory(repo.dir, "calc.c", { at }, deps(home));
    const cold = gitCallCount() - first;
    expect(has(at)).toBe(true);
    expect(has(head)).toBe(false); // nothing stored under HEAD by an `at` read

    const warmStart = gitCallCount();
    const warm = await askHistory(repo.dir, "calc.c", { at }, deps(home));
    expect(gitCallCount() - warmStart).toBeLessThan(cold); // the `at` entry is reused
    expect(warm.commits).toHaveLength(3);

    const latest = await askHistory(repo.dir, "calc.c", {}, deps(home)); // same home, no `at`
    expect(latest.headSha).toBe(head);
    expect(latest.commits).toHaveLength(COMMITS);
    expect(has(head)).toBe(true);
  });

  it("is unchanged without `at`, and `at` = HEAD gives the same answer", async () => {
    const plain = await askHistory(repo.dir, "calc.c", {}, deps(makeHome()));
    expect(plain.headSha).toBe(repo.shas[COMMITS - 1]);
    expect(plain.commits).toHaveLength(COMMITS);
    const pinned = await askHistory(
      repo.dir,
      "calc.c",
      { at: repo.shas[COMMITS - 1]! },
      deps(makeHome()),
    );
    expect(pinned).toEqual(plain);
  });

  it("makes no extra git call", async () => {
    const calls = async (options: { at?: string }): Promise<number> => {
      const before = gitCallCount();
      await askHistory(repo.dir, "calc.c", { ...options, lines: [1, 2] }, deps(makeHome()));
      return gitCallCount() - before;
    };
    const without = await calls({});
    const withAt = await calls({ at: repo.shas[1]! });
    expect(withAt).toBe(without);
  });

  it("rejects anything but a full lower-case 40-hex SHA before any git call", async () => {
    const sha = repo.shas[1]!;
    const bad = [
      sha.slice(0, 12),
      sha.toUpperCase(),
      "HEAD",
      "main",
      `${sha}0`,
      "",
      "--output=oops",
      `${sha} `,
    ];
    const before = gitCallCount();
    for (const at of bad) {
      await expect(askHistory(repo.dir, "calc.c", { at }, deps(makeHome())), at).rejects.toBeInstanceOf(
        HadesConfigError,
      );
    }
    expect(gitCallCount()).toBe(before);
  });

  it("surfaces a well-formed SHA that is not in the repo as the usual git error", async () => {
    await expect(
      askHistory(repo.dir, "calc.c", { at: "0".repeat(40) }, deps(makeHome())),
    ).rejects.toBeInstanceOf(GitError);
  });
});
