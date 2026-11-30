import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { askHistory } from "../src/ask/ask-history.js";
import { createFakeHost } from "./helpers/fake-host.js";
import { git, makeRepo, type TestRepo } from "./helpers/repo.js";

// 40 commits: more than the anonymous budget (30), fewer than the default maxCommits (50).
const COMMITS = 40;
const GHE_API = "https://ghe.example.test/api/v3";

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

/** Ask with a recording fake host; `origin` and the environment decide the budget. */
async function ask(
  origin: string,
  env: NodeJS.ProcessEnv,
  options: { maxHostRequests?: number } = {},
): Promise<{ requests: number; calls: number; disabled: boolean }> {
  if (git(repo.dir, "remote").trim() === "") git(repo.dir, "remote", "add", "origin", origin);
  else git(repo.dir, "remote", "set-url", "origin", origin);
  const fake = createFakeHost();
  const answer = await askHistory(
    repo.dir,
    "calc.c",
    { ...options },
    { host: fake.host, llm: null, hadesHome: makeHome(), env },
  );
  expect(answer.commits).toHaveLength(COMMITS);
  if (answer.host.mode === "local") throw new Error("expected a host answer");
  return {
    requests: answer.host.requests,
    calls: fake.calls.pulls.length + fake.calls.issues.length + fake.calls.comments.length,
    disabled: answer.host.disabled === true,
  };
}

const GITHUB_ORIGIN = "https://github.com/octo/lib.git";
const GHE_ORIGIN = "https://ghe.example.test/octo/lib.git";

describe("host request budget default", () => {
  it("is 30 without a token", async () => {
    const result = await ask(GITHUB_ORIGIN, {});
    expect(result).toMatchObject({ requests: 30, calls: 30, disabled: false });
  });

  it("is 30 with a blank token", async () => {
    const result = await ask(GITHUB_ORIGIN, { GITHUB_TOKEN: "   " });
    expect(result.requests).toBe(30);
  });

  it("is 100 with the repo host's own token (all 40 commits are read)", async () => {
    const result = await ask(GITHUB_ORIGIN, { GITHUB_TOKEN: "own-token-1" });
    expect(result.requests).toBe(COMMITS);
  });

  it("stays 30 when only the other host's token is set (github.com repo, Enterprise token)", async () => {
    const result = await ask(GITHUB_ORIGIN, {
      HADES_GITHUB_ENTERPRISE_TOKEN: "other-token-2",
      HADES_GITHUB_API_URL: GHE_API,
    });
    expect(result.requests).toBe(30);
  });

  it("is 100 for an Enterprise repo with the Enterprise token", async () => {
    const result = await ask(GHE_ORIGIN, {
      HADES_GITHUB_ENTERPRISE_TOKEN: "own-token-3",
      HADES_GITHUB_API_URL: GHE_API,
    });
    expect(result.requests).toBe(COMMITS);
  });

  it("stays 30 for an Enterprise repo with only GITHUB_TOKEN set", async () => {
    const result = await ask(GHE_ORIGIN, { GITHUB_TOKEN: "other-token-4", HADES_GITHUB_API_URL: GHE_API });
    expect(result.requests).toBe(30);
  });

  it("lets an explicit value win, with or without a token", async () => {
    expect((await ask(GITHUB_ORIGIN, {}, { maxHostRequests: 5 })).requests).toBe(5);
    expect((await ask(GITHUB_ORIGIN, { GITHUB_TOKEN: "own-token-1" }, { maxHostRequests: 5 })).requests).toBe(5);
    expect((await ask(GITHUB_ORIGIN, {}, { maxHostRequests: 35 })).requests).toBe(35);
  });

  it("turns host reads off with 0, even with a token", async () => {
    const result = await ask(GITHUB_ORIGIN, { GITHUB_TOKEN: "own-token-1" }, { maxHostRequests: 0 });
    expect(result).toEqual({ requests: 0, calls: 0, disabled: true });
  });

  it("rejects the old option names", async () => {
    await expect(askHistory(repo.dir, "calc.c", { maxGithubRequests: 5 } as never, { llm: null })).rejects.toThrow(
      /Invalid options/,
    );
  });
});
