import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitError, HadesConfigError } from "../src/errors.js";
import { gitCallCount, gitEnvironment, runGit } from "../src/git/exec.js";
import { registerTemp } from "../src/summon/temp-registry.js";
import { makeRepo } from "./helpers/repo.js";

describe("runGit", () => {
  it("removes Git repository overrides using platform-specific case rules", () => {
    const source = { git_dir: "other", GIT_WORK_TREE: "other", KEEP_ME: "yes" };
    const windows = gitEnvironment(source, "win32");
    expect(windows.git_dir).toBeUndefined();
    expect(windows.GIT_WORK_TREE).toBeUndefined();
    expect(windows.KEEP_ME).toBe("yes");
    const unix = gitEnvironment(source, "linux");
    expect(unix.git_dir).toBe("other");
    expect(unix.GIT_WORK_TREE).toBeUndefined();
    expect(source.git_dir).toBe("other");
  });

  it("removes the LLM key while preserving unrelated Git environment", () => {
    const env = gitEnvironment({
      HADES_LLM_API_KEY: "secret",
      hades_llm_api_key: "variant",
      KEEP_ME: "yes",
    });
    expect(env.KEEP_ME).toBe("yes");
    expect(env.HADES_LLM_API_KEY).toBeUndefined();
    if (process.platform === "win32") {
      expect(Object.keys(env).filter((name) => name.toUpperCase() === "HADES_LLM_API_KEY")).toEqual([]);
    } else {
      expect(env.hades_llm_api_key).toBe("variant");
    }
  });

  it("removes the GitHub token while preserving unrelated Git environment", () => {
    const env = gitEnvironment({
      GITHUB_TOKEN: "secret",
      github_token: "variant",
      KEEP_ME: "yes",
    });
    expect(env.KEEP_ME).toBe("yes");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    if (process.platform === "win32") {
      expect(Object.keys(env).filter((name) => name.toUpperCase() === "GITHUB_TOKEN")).toEqual([]);
    } else {
      expect(env.github_token).toBe("variant");
    }
  });

  it("redacts the API key from GitError details", () => {
    const previous = process.env.HADES_LLM_API_KEY;
    process.env.HADES_LLM_API_KEY = "secret-key-123";
    try {
      const err = new GitError("git worktree add", 1, "hook saw secret-key-123");
      expect(err.message).not.toContain("secret-key-123");
      expect(err.stderr).not.toContain("secret-key-123");
      expect(err.stderr).toContain("***");
    } finally {
      if (previous === undefined) delete process.env.HADES_LLM_API_KEY;
      else process.env.HADES_LLM_API_KEY = previous;
    }
  });
  it("returns stdout", async () => {
    const r = await runGit(process.cwd(), ["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^git version/);
  });

  it("throws GitError on non-zero exit", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      await expect(runGit(repo.dir, ["cat-file", "-e", "deadbeef"])).rejects.toBeInstanceOf(GitError);
    } finally {
      repo.cleanup();
    }
  });

  it("GitError carries exit code and command", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      const err = await runGit(repo.dir, ["cat-file", "-e", "deadbeef"]).catch((e) => e);
      expect(err).toBeInstanceOf(GitError);
      expect(err.code).not.toBe(0);
      expect(err.command).toContain("cat-file");
    } finally {
      repo.cleanup();
    }
  });

  it("throws GitError (even with allowFail) when cwd does not exist", async () => {
    await expect(
      runGit("Z:\\no\\such\\dir\\hades", ["--version"], { allowFail: true }),
    ).rejects.toBeInstanceOf(GitError);
  });

  it("returns the result with allowFail", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      const r = await runGit(repo.dir, ["cat-file", "-e", "deadbeef"], { allowFail: true });
      expect(r.code).not.toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  it("writes input to stdin and closes it", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      const sha = repo.shas[0] ?? "";
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      const r = await runGit(repo.dir, ["cat-file", "--batch-check"], { input: `${sha}\n` });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toMatch(new RegExp(`^${sha} commit \\d+$`));
    } finally {
      repo.cleanup();
    }
  });

  it("counts every runGit call", async () => {
    const before = gitCallCount();
    await runGit(process.cwd(), ["--version"]);
    expect(gitCallCount()).toBe(before + 1);
  });
});

describe("runGit indexFile", () => {
  const made: string[] = [];

  /** A new temp folder; `registerTemp` makes the global leak check cover it. */
  function tempFolder(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    registerTemp(dir);
    made.push(dir);
    return dir;
  }

  afterEach(() => {
    while (made.length > 0) rmSync(made.pop() as string, { recursive: true, force: true });
  });

  /** `git rev-parse --git-path index` prints the index git will use; it honours GIT_INDEX_FILE. */
  async function indexSeenByGit(cwd: string, indexFile?: string): Promise<string> {
    const r = await runGit(cwd, ["rev-parse", "--git-path", "index"], indexFile ? { indexFile } : {});
    return r.stdout.trim().replace(/\\/g, "/").toLowerCase();
  }

  function norm(p: string): string {
    return p.replace(/\\/g, "/").toLowerCase();
  }

  it("never lets an inherited GIT_INDEX_FILE reach git", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    const previous = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = path.join(tmpdir(), "inherited-index");
    try {
      const seen = await indexSeenByGit(repo.dir);
      expect(seen.endsWith(".git/index")).toBe(true);
      expect(seen).not.toContain("inherited-index");
    } finally {
      if (previous === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previous;
      repo.cleanup();
    }
  });

  it("passes indexFile to git for a file in a hades-judgment-index-* folder", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      const folder = tempFolder("hades-judgment-index-");
      const file = path.join(folder, "index");
      expect(await indexSeenByGit(repo.dir, file)).toBe(norm(file));
      const nested = path.join(folder, "sub", "index");
      expect(await indexSeenByGit(repo.dir, nested)).toBe(norm(nested));
    } finally {
      repo.cleanup();
    }
  });

  it("refuses everything else with a HadesConfigError, starting no process and counting no call", async () => {
    const repo = makeRepo([{ message: "init", files: { "a.txt": "a" } }]);
    try {
      const good = tempFolder("hades-judgment-index-");
      const other = tempFolder("hades-other-");
      const outside = tempFolder("hades-outside-");
      writeFileSync(path.join(outside, "index"), "x");
      const refused: Record<string, string> = {
        "the Repo's own index": path.join(repo.dir, ".git", "index"),
        "a temp folder with another name": path.join(other, "index"),
        "a look-alike name without the trailing dash": path.join(tmpdir(), "hades-judgment-index", "index"),
        "the folder itself": good,
        "a file directly in the temp directory": path.join(tmpdir(), "hades-judgment-index-file"),
        "a .. path that leaves the folder": path.join(good, "..", "index"),
        "a .. path that leaves the temp directory": path.join(good, "..", "..", "index"),
        "a relative path": "index",
        "an empty path": "",
      };
      const before = gitCallCount();
      for (const [label, indexFile] of Object.entries(refused)) {
        const error = await runGit(repo.dir, ["--version"], { indexFile }).catch((e) => e);
        expect(error, label).toBeInstanceOf(HadesConfigError);
      }
      expect(gitCallCount()).toBe(before);

      // A link inside the folder that points out of it, and a prefixed folder that is itself a
      // link to somewhere else. Skipped when links cannot be made.
      const linkInside = path.join(good, "linkdir");
      const linkFolder = path.join(tmpdir(), `hades-judgment-index-link-${path.basename(good)}`);
      for (const [label, link] of [
        ["a link inside the folder pointing outside", linkInside],
        ["a prefixed folder that is a link", linkFolder],
      ] as const) {
        try {
          symlinkSync(outside, link, "junction");
        } catch {
          continue;
        }
        made.push(link);
        const error = await runGit(repo.dir, ["--version"], {
          indexFile: path.join(link, "index"),
        }).catch((e) => e);
        expect(error, label).toBeInstanceOf(HadesConfigError);
        rmSync(link, { recursive: true, force: true });
        made.pop();
      }
      mkdirSync(path.join(good, "after"), { recursive: true }); // the folders are still usable
      expect(gitCallCount()).toBe(before);
    } finally {
      repo.cleanup();
    }
  });
});

describe("gitEnvironment host tokens", () => {
  it("removes the Enterprise token and keeps unrelated variables", () => {
    const env = gitEnvironment({
      HADES_GITHUB_ENTERPRISE_TOKEN: "secret",
      hades_github_enterprise_token: "variant",
      KEEP_ME: "yes",
    }, "win32");
    expect(env.KEEP_ME).toBe("yes");
    expect(Object.keys(env).filter((n) => n.toUpperCase() === "HADES_GITHUB_ENTERPRISE_TOKEN")).toEqual([]);
    const unix = gitEnvironment({ hades_github_enterprise_token: "variant", HADES_GITHUB_ENTERPRISE_TOKEN: "x" }, "linux");
    expect(unix.HADES_GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(unix.hades_github_enterprise_token).toBe("variant");
  });
});
