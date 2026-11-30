import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askHistory } from "../src/ask/ask-history.js";
import { repoId } from "../src/cache/repo-id.js";
import { gitEnvironment } from "../src/git/exec.js";
import type { LlmClient } from "../src/llm/types.js";
import { testCommandEnv } from "../src/summon/process.js";
import { createFakeHost } from "./helpers/fake-host.js";
import { git, makeRepo } from "./helpers/repo.js";

const TOKEN = "hadestoken-marker-1";
const API_KEY = "hadeskey-marker-2";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
  delete process.env["GITHUB_TOKEN"];
  delete process.env["HADES_GITHUB_ENTERPRISE_TOKEN"];
  delete process.env["HADES_GITHUB_API_URL"];
  delete process.env["HADES_LLM_API_KEY"];
});

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), name));
  tempDirs.push(dir);
  return dir;
}

function dumpCache(home: string, repoDir: string): string {
  const dbPath = path.join(home, repoId(repoDir), "cache.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    const out: Record<string, unknown> = {};
    for (const table of tables) {
      out[table.name] = db.prepare(`SELECT * FROM "${table.name}"`).all();
    }
    return JSON.stringify(out);
  } finally {
    db.close();
  }
}

describe("secrets", () => {
  it("keeps the token and API key out of answers, warnings, errors, cache and git env", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    process.env["HADES_LLM_API_KEY"] = API_KEY;

    const repo = makeRepo([
      { message: "create", files: { "calc.c": "int add(int a, int b) {\n  return a;\n}\n" } },
      { message: "tweak", files: { "calc.c": "int add(int a, int b) {\n  return a + 1;\n}\n" } },
    ]);
    const home = tempDir("hades-home-");
    try {
      git(repo.dir, "remote", "add", "origin", "https://github.com/octo/lib.git");
      const sha = repo.shas[0] ?? "";
      const fake = createFakeHost(
        { pulls: {}, comments: {}, issues: {} },
        { pulls: { [sha]: { error: `boom ${TOKEN}` } } },
      );
      const throwingLlm: LlmClient = {
        complete: async () => {
          throw new Error(`nope ${API_KEY} down`);
        },
      };
      const answer = await askHistory(
        repo.dir,
        "calc.c",
        { lines: [1, 2], symbol: "add" },
        { host: fake.host, llm: throwingLlm, hadesHome: home },
      );

      expect(JSON.stringify(answer)).not.toContain(TOKEN);
      expect(JSON.stringify(answer)).not.toContain(API_KEY);
      for (const warning of answer.warnings) {
        expect(warning).not.toContain(TOKEN);
        expect(warning).not.toContain(API_KEY);
      }
      expect(dumpCache(home, repo.dir)).not.toContain(TOKEN);
      expect(dumpCache(home, repo.dir)).not.toContain(API_KEY);

      const childEnv = gitEnvironment();
      expect(Object.values(childEnv).join("\n")).not.toContain(TOKEN);
      expect(Object.values(childEnv).join("\n")).not.toContain(API_KEY);

      const thrown = await askHistory("Z:\\no\\such\\dir\\hades", "f.c").catch((e) => e);
      expect(String(thrown)).not.toContain(TOKEN);
      expect(String(thrown)).not.toContain(API_KEY);
    } finally {
      repo.cleanup();
    }
  });

  const ENTERPRISE_TOKEN = "hadesenterprise-marker-3";
  const URL_USER = "urluser-marker-4";
  const URL_PASSWORD = "urlpass-marker-5";
  const ORIGIN_USER = "originuser-marker-6";
  const ORIGIN_PASSWORD = "originpass-marker-7";
  const ALL_MARKERS = [TOKEN, ENTERPRISE_TOKEN, API_KEY, URL_USER, URL_PASSWORD, ORIGIN_USER, ORIGIN_PASSWORD];

  function expectNone(text: string): void {
    for (const marker of ALL_MARKERS) expect(text).not.toContain(marker);
  }

  function newRepo(): ReturnType<typeof makeRepo> {
    return makeRepo([
      { message: "create", files: { "calc.c": "int add(int a, int b) {\n  return a;\n}\n" } },
      { message: "tweak", files: { "calc.c": "int add(int a, int b) {\n  return a + 1;\n}\n" } },
    ]);
  }

  it("keeps both Host tokens, URL credentials and an origin with credentials out of everything (Enterprise repo)", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    process.env["HADES_GITHUB_ENTERPRISE_TOKEN"] = ENTERPRISE_TOKEN;
    process.env["HADES_GITHUB_API_URL"] = "https://ghe.example.test/api/v3";
    process.env["HADES_LLM_API_KEY"] = API_KEY;
    const repo = newRepo();
    const home = tempDir("hades-home-");
    try {
      const origin = `https://${ORIGIN_USER}:${ORIGIN_PASSWORD}@ghe.example.test/octo/lib.git`;
      git(repo.dir, "remote", "add", "origin", origin);
      const sha = repo.shas[0] ?? "";
      const fake = createFakeHost(
        { pulls: {}, comments: {}, issues: {} },
        { pulls: { [sha]: { error: `boom ${TOKEN} and ${ENTERPRISE_TOKEN}` } } },
        { host: "ghe.example.test", name: "GitHub Enterprise (ghe.example.test)" },
      );
      const answer = await askHistory(
        repo.dir,
        "calc.c",
        { lines: [1, 2], symbol: "add" },
        { host: fake.host, llm: null, hadesHome: home },
      );
      // The repo is recognised as the Enterprise host; the answer carries only host and project.
      expect(answer.host).toMatchObject({ mode: "github", host: "ghe.example.test", project: "octo/lib" });
      expectNone(JSON.stringify(answer));
      for (const warning of answer.warnings) expectNone(warning);
      expect(answer.warnings.join("\n")).toContain("GitHub Enterprise (ghe.example.test) request failed");
      expectNone(dumpCache(home, repo.dir));
      expect(dumpCache(home, repo.dir)).not.toContain(origin);
      expectNone(Object.values(gitEnvironment()).join("\n"));
      expectNone(Object.values(testCommandEnv(process.env)).join("\n"));
      const thrown = await askHistory("Z:\\no\\such\\dir\\hades", "f.c").catch((e) => e);
      expectNone(String(thrown));
    } finally {
      repo.cleanup();
    }
  });

  it("keeps credentials out of the warning for an invalid HADES_GITHUB_API_URL", async () => {
    process.env["GITHUB_TOKEN"] = TOKEN;
    process.env["HADES_GITHUB_ENTERPRISE_TOKEN"] = ENTERPRISE_TOKEN;
    const badUrl = `https://${URL_USER}:${URL_PASSWORD}@ghe.example.test/api/v3`;
    process.env["HADES_GITHUB_API_URL"] = badUrl;
    const repo = newRepo();
    const home = tempDir("hades-home-");
    try {
      git(repo.dir, "remote", "add", "origin", `https://${ORIGIN_USER}:${ORIGIN_PASSWORD}@ghe.example.test/octo/lib.git`);
      const answer = await askHistory(repo.dir, "calc.c", {}, { llm: null, hadesHome: home });
      // The Enterprise host was ignored, so the remote is unknown: local-only mode, with the reason.
      expect(answer.host).toEqual({ mode: "local" });
      expect(answer.warnings).toContain("HADES_GITHUB_API_URL ignored: it must not contain a user name or password");
      expectNone(JSON.stringify(answer));
      expectNone(dumpCache(home, repo.dir));
      expect(dumpCache(home, repo.dir)).not.toContain("ghe.example.test");
    } finally {
      repo.cleanup();
    }
  });

  it("redacts an Enterprise token from an error thrown for a bad option", async () => {
    process.env["HADES_GITHUB_ENTERPRISE_TOKEN"] = ENTERPRISE_TOKEN;
    const thrown = await askHistory(`Z:\\no\\such\\dir\\${ENTERPRISE_TOKEN}`, "f.c").catch((e) => e);
    expect(String(thrown)).not.toContain(ENTERPRISE_TOKEN);
  });
});
