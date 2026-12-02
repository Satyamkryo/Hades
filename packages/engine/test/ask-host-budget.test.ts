import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { askHistory, defaultHostBudgetLimit, type SharedHostBudget } from "../src/ask/ask-history.js";
import { HadesConfigError } from "../src/errors.js";
import { gitCallCount } from "../src/git/exec.js";
import { readHostSettings } from "../src/hosts/config.js";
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

describe("shared host budget", () => {
  const originEnv = (origin: string): void => {
    if (git(repo.dir, "remote").trim() === "") git(repo.dir, "remote", "add", "origin", origin);
    else git(repo.dir, "remote", "set-url", "origin", origin);
  };
  // A fresh home each call, so the host cache never makes a request free.
  const run = (
    fake: ReturnType<typeof createFakeHost>,
    hostBudget: SharedHostBudget,
    env: NodeJS.ProcessEnv = {},
  ) =>
    askHistory(repo.dir, "calc.c", {}, { host: fake.host, llm: null, hadesHome: makeHome(), env, hostBudget });
  const hostOf = (answer: Awaited<ReturnType<typeof run>>) => {
    if (answer.host.mode === "local") throw new Error("expected a host answer");
    return answer.host;
  };

  it("defaultHostBudgetLimit is 100 with the host's own token and 30 otherwise", () => {
    expect(defaultHostBudgetLimit(readHostSettings({}), "github.com")).toBe(30);
    expect(defaultHostBudgetLimit(readHostSettings({ GITHUB_TOKEN: "t" }), "github.com")).toBe(100);
    expect(defaultHostBudgetLimit(readHostSettings({ GITHUB_TOKEN: "   " }), "github.com")).toBe(30);
    // The other host's token never counts.
    const enterprise = { HADES_GITHUB_ENTERPRISE_TOKEN: "t", HADES_GITHUB_API_URL: GHE_API };
    expect(defaultHostBudgetLimit(readHostSettings(enterprise), "github.com")).toBe(30);
    expect(defaultHostBudgetLimit(readHostSettings(enterprise), "ghe.example.test")).toBe(100);
  });

  it("is spent across calls in order and stops host reads when spent", async () => {
    originEnv(GITHUB_ORIGIN);
    const budget: SharedHostBudget = { limit: 50, used: 0, rateLimited: false };

    const first = createFakeHost();
    const a = hostOf(await run(first, budget));
    expect(a.requests).toBe(COMMITS); // 40 of 50
    expect(budget.used).toBe(COMMITS);

    const second = createFakeHost();
    const b = hostOf(await run(second, budget));
    expect(b.requests).toBe(10); // only what is left
    expect(budget.used).toBe(50);
    // Budget order: newest commits first, so the same ten as at the start of the first call.
    expect(second.calls.pulls).toEqual(first.calls.pulls.slice(0, 10));

    const third = createFakeHost();
    const c = hostOf(await run(third, budget));
    expect(c).toMatchObject({ requests: 0, disabled: true });
    expect(third.calls.pulls).toEqual([]);
    expect(budget.used).toBe(50);
  });

  it("marks commits incomplete and warns when the shared budget runs out", async () => {
    originEnv(GITHUB_ORIGIN);
    const budget: SharedHostBudget = { limit: 10, used: 0, rateLimited: false };
    const answer = await run(createFakeHost(), budget);
    expect(hostOf(answer).requests).toBe(10);
    expect(answer.warnings.some((w) => /request budget reached/.test(w))).toBe(true);
  });

  it("stops later calls after a rate limit, whatever is left of the budget", async () => {
    originEnv(GITHUB_ORIGIN);
    const budget: SharedHostBudget = { limit: 100, used: 0, rateLimited: false };
    // Every commit is rate limited, so the first request made is the one that hits the limit.
    const scripts = Object.fromEntries(repo.shas.map((sha) => [sha, "rate-limited" as const]));
    const limited = createFakeHost({ pulls: {}, comments: {}, issues: {} }, { pulls: scripts });
    const a = hostOf(await run(limited, budget));
    expect(a.rateLimited).toBe(true);
    expect(budget.rateLimited).toBe(true);
    // The reset time of the rate limit is kept on the budget (the fake host gives none, so it is the 60 s fallback).
    expect(Date.parse(budget.resetAt ?? "")).toBeGreaterThan(Date.now());
    expect(budget.used).toBe(1);

    const later = createFakeHost();
    const b = hostOf(await run(later, budget));
    expect(b).toMatchObject({ requests: 0, disabled: true });
    expect(later.calls.pulls).toEqual([]);
    expect(budget.used).toBe(1);
  });

  it("with limit 30 and nothing spent, behaves like the default of 30 without a shared budget", async () => {
    originEnv(GITHUB_ORIGIN);
    const budget: SharedHostBudget = { limit: 30, used: 0, rateLimited: false };
    const shared = hostOf(await run(createFakeHost(), budget));
    const plain = await ask(GITHUB_ORIGIN, {});
    expect(shared.requests).toBe(plain.requests);
    expect(shared.requests).toBe(30);
  });

  it("leaves the budget alone when the repo has no host", async () => {
    git(repo.dir, "remote", "remove", "origin");
    const budget: SharedHostBudget = { limit: 30, used: 0, rateLimited: false };
    const answer = await run(createFakeHost(), budget);
    expect(answer.host.mode).toBe("local");
    expect(budget).toEqual({ limit: 30, used: 0, rateLimited: false });
  });

  it("rejects maxHostRequests together with a shared budget before any git call", async () => {
    const budget: SharedHostBudget = { limit: 30, used: 0, rateLimited: false };
    const before = gitCallCount();
    for (const maxHostRequests of [0, 5, 100]) {
      await expect(
        askHistory(repo.dir, "calc.c", { maxHostRequests }, { host: null, llm: null, hadesHome: makeHome(), hostBudget: budget }),
      ).rejects.toBeInstanceOf(HadesConfigError);
    }
    expect(gitCallCount()).toBe(before);
    expect(budget.used).toBe(0);
  });
});
