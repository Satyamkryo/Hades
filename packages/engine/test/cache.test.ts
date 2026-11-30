import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Echo } from "../src/ask/types.js";
import { repoId } from "../src/cache/repo-id.js";
import { openCache } from "../src/cache/store.js";

const tempDirs: string[] = [];

function makeTemp(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), name));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function echoFor(sha: string, text: string): Echo {
  return {
    sha,
    issueNumbers: [],
    confidence: "said",
    text,
    source: { kind: "commit-message", ref: sha },
  };
}

describe("repoId", () => {
  it("is stable and 16 hex chars", () => {
    const repo = makeTemp("hades-repo-");
    expect(repoId(repo)).toBe(repoId(repo));
    expect(repoId(repo)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("folds case on Windows", () => {
    const repo = makeTemp("hades-repo-");
    const folded = repoId(repo) === repoId(repo.toLowerCase());
    if (process.platform === "win32") {
      expect(folded).toBe(true);
    } else {
      expect(typeof folded).toBe("boolean");
    }
  });
});

describe("openCache", () => {
  it("stores the database in a temp hades home", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const { cache, warning } = openCache(repo, { hadesHome: home });
    try {
      expect(warning).toBeUndefined();
      expect(existsSync(path.join(home, repoId(repo), "cache.db"))).toBe(true);
      expect(existsSync(path.join(home, `${repoId(repo)}.db`))).toBe(false);
      expect(cache.warnings()).toEqual([]);
    } finally {
      cache.close();
    }
  });

  it("refuses a database path inside the repo", () => {
    const repo = makeTemp("hades-repo-");
    const home = path.join(repo, "nested-home");
    const { cache, warning } = openCache(repo, {
      hadesHome: home,
    });
    try {
      expect(warning).toContain("inside the repo");
      expect(warning?.startsWith("cache:")).toBe(true);
      expect(existsSync(home)).toBe(false);
      cache.putState("k", "v");
      expect(cache.getState("k")).toBeUndefined();
      expect(cache.warnings()).toEqual([]);
    } finally {
      cache.close();
    }
  });

  it("rounds-trips commits, reads and state", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const { cache } = openCache(repo, { hadesHome: home });
    try {
      const sha = "a".repeat(40);
      cache.putCommits([{ sha, message: "m", author: "a", date: "d", ct: 7 }]);
      expect(cache.getCommit(sha)).toMatchObject({ sha, ct: 7 });
      expect(cache.getCommit("b".repeat(40))).toBeUndefined();
      cache.putRead("read-key", { commits: [1] });
      expect(cache.getRead("read-key")).toEqual({ commits: [1] });
      cache.putState("s", "v");
      expect(cache.getState("s")).toBe("v");
      expect(cache.getState("missing")).toBeUndefined();
      expect(cache.warnings()).toEqual([]);
    } finally {
      cache.close();
    }
  });

  it("expires host rows after the TTL", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const { cache } = openCache(repo, { hadesHome: home });
    try {
      const scope = { host: "github.com", project: "octo/lib" };
      cache.putHost(scope, "pulls:abc", [{ n: 1 }], 1000);
      expect(cache.getHost(scope, "pulls:abc", 1000 + 999, 1000)).toEqual([{ n: 1 }]);
      expect(cache.getHost(scope, "pulls:abc", 1000 + 1000, 1000)).toBeUndefined();
      expect(cache.getHost(scope, "absent", 1000, 1000)).toBeUndefined();
    } finally {
      cache.close();
    }
  });

  it("overwrites an echo when the input key changes", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const sha = "c".repeat(40);
    const { cache } = openCache(repo, { hadesHome: home });
    try {
      cache.putEcho(sha, "key-1", echoFor(sha, "first"));
      expect(cache.getEcho(sha, "key-1")?.text).toBe("first");
      cache.putEcho(sha, "key-2", echoFor(sha, "second"));
      expect(cache.getEcho(sha, "key-1")).toBeUndefined();
      expect(cache.getEcho(sha, "key-2")?.text).toBe("second");
    } finally {
      cache.close();
    }
  });

  it("recreates tables on a version bump", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const sha = "d".repeat(40);
    const first = openCache(repo, { hadesHome: home });
    first.cache.putCommits([{ sha, message: "m", author: "a", date: "d", ct: 1 }]);
    expect(first.cache.getCommit(sha)).toMatchObject({ sha });
    first.cache.close();

    const dbPath = path.join(home, repoId(repo), "cache.db");
    const raw = new Database(dbPath);
    try {
      raw.pragma("user_version = 1");
      raw.exec("CREATE TABLE IF NOT EXISTS github (key TEXT PRIMARY KEY, json TEXT, fetched_at INTEGER)");
    } finally {
      raw.close();
    }

    const second = openCache(repo, { hadesHome: home });
    try {
      expect(second.warning).toBeUndefined();
      expect(second.cache.getCommit(sha)).toBeUndefined();
      second.cache.putState("s", "v");
      expect(second.cache.getState("s")).toBe("v");
    } finally {
      second.cache.close();
    }
  });

  it("gives a no-op cache and a warning for a corrupt file", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const dbPath = path.join(home, repoId(repo), "cache.db");
    mkdirSync(path.dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, "not a database");
    for (const suffix of ["-wal", "-shm"]) {
      rmSync(`${dbPath}${suffix}`, { force: true });
    }
    const { cache, warning } = openCache(repo, { hadesHome: home });
    try {
      expect(warning?.startsWith("cache:")).toBe(true);
      cache.putState("k", "v");
      expect(cache.getState("k")).toBeUndefined();
    } finally {
      cache.close();
    }
  });

  it("goes no-op with one warning after a failure", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const { cache } = openCache(repo, { hadesHome: home });
    cache.close();
    expect(cache.getState("k")).toBeUndefined();
    expect(cache.warnings().filter((w) => w.startsWith("cache:"))).toHaveLength(1);
    expect(cache.getState("k")).toBeUndefined();
    expect(cache.warnings().filter((w) => w.startsWith("cache:"))).toHaveLength(1);
  });
});

describe("host table and layout", () => {
  const A = { host: "github.com", project: "octo/lib" };

  it("rebuilds a version 1 file: old tables are gone, the host table works", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const first = openCache(repo, { hadesHome: home });
    first.cache.close();
    const dbPath = path.join(home, repoId(repo), "cache.db");
    const raw = new Database(dbPath);
    try {
      raw.pragma("user_version = 1");
      raw.exec("DROP TABLE host; CREATE TABLE github (key TEXT PRIMARY KEY, json TEXT, fetched_at INTEGER)");
      raw.prepare("INSERT INTO github VALUES ('pulls:abc', '[1]', 1000)").run();
    } finally {
      raw.close();
    }
    const second = openCache(repo, { hadesHome: home });
    try {
      expect(second.warning).toBeUndefined();
      second.cache.putHost(A, "pulls:abc", [2], 1000);
      expect(second.cache.getHost(A, "pulls:abc", 1000, 5000)).toEqual([2]);
      expect(second.cache.warnings()).toEqual([]);
    } finally {
      second.cache.close();
    }
    const check = new Database(dbPath, { readonly: true });
    try {
      expect(check.pragma("user_version", { simple: true })).toBe(2);
      const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
        (r) => r.name,
      );
      expect(tables).toContain("host");
      expect(tables).not.toContain("github");
    } finally {
      check.close();
    }
  });

  it("never shares a row between two hosts or two projects", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const { cache } = openCache(repo, { hadesHome: home });
    try {
      const B = { host: "ghe.example.test", project: "octo/lib" };
      const C = { host: "github.com", project: "octo/other" };
      cache.putHost(A, "pulls:abc", ["a"], 1000);
      expect(cache.getHost(B, "pulls:abc", 1000, 5000)).toBeUndefined();
      expect(cache.getHost(C, "pulls:abc", 1000, 5000)).toBeUndefined();
      cache.putHost(B, "pulls:abc", ["b"], 1000);
      cache.putHost(C, "pulls:abc", ["c"], 1000);
      expect(cache.getHost(A, "pulls:abc", 1000, 5000)).toEqual(["a"]);
      expect(cache.getHost(B, "pulls:abc", 1000, 5000)).toEqual(["b"]);
      expect(cache.getHost(C, "pulls:abc", 1000, 5000)).toEqual(["c"]);
      expect(cache.warnings()).toEqual([]);
    } finally {
      cache.close();
    }
  });

  it("never opens, moves or deletes a legacy <repo-id>.db file", () => {
    const repo = makeTemp("hades-repo-");
    const home = makeTemp("hades-home-");
    const legacy = path.join(home, `${repoId(repo)}.db`);
    const legacyBytes = "legacy cache, not a database";
    writeFileSync(legacy, legacyBytes);
    const before = statSync(legacy).mtimeMs;
    const { cache, warning } = openCache(repo, { hadesHome: home });
    try {
      expect(warning).toBeUndefined();
      cache.putState("k", "v");
      expect(cache.getState("k")).toBe("v");
    } finally {
      cache.close();
    }
    expect(readFileSync(legacy, "utf8")).toBe(legacyBytes);
    expect(statSync(legacy).mtimeMs).toBe(before);
    expect(existsSync(path.join(home, repoId(repo), "cache.db"))).toBe(true);
  });

  it("refuses a cache folder inside the repo", () => {
    const repo = makeTemp("hades-repo-");
    const { cache, warning } = openCache(repo, { hadesHome: path.join(repo, "home") });
    try {
      expect(warning).toContain("inside the repo");
      expect(existsSync(path.join(repo, "home"))).toBe(false);
      cache.putHost(A, "k", 1, 1000);
      expect(cache.getHost(A, "k", 1000, 5000)).toBeUndefined();
    } finally {
      cache.close();
    }
  });
});
