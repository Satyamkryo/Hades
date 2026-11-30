import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HistoryCommit } from "../src/ask/types.js";
import { openCache } from "../src/cache/store.js";
import {
  buildEchoes,
  echoInputKey,
  type EchoBuildItem,
} from "../src/echo/build.js";
import { ECHO_PROMPT_VERSION, echoSystemPrompt } from "../src/echo/llm-echo.js";
import { RULE_ORDER_VERSION, ruleOrderEcho } from "../src/echo/rule-order.js";
import { collectSources, MAX_REVIEW_SOURCES } from "../src/echo/sources.js";
import type { CommitContext } from "../src/hosts/context.js";
import type { HostReviewComment } from "../src/hosts/types.js";
import { createFakeHost } from "./helpers/fake-host.js";
import type { LlmClient } from "../src/llm/types.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), name));
  tempDirs.push(dir);
  return dir;
}

function commit(sha: string, message: string): HistoryCommit {
  return {
    sha,
    message,
    author: "a",
    date: "2024-01-01T00:00:00+00:00",
    diff: `diff ${sha.slice(0, 4)}`,
    diffTruncated: false,
    foundBy: [],
  };
}

function item(sha: string, message: string, context?: CommitContext): EchoBuildItem {
  return { commit: commit(sha, message), context };
}

function inferredLlm(): { calls: string[]; client: LlmClient } {
  const calls: string[] = [];
  return {
    calls,
    client: {
      complete: async (_system: string, user: string) => {
        calls.push(user);
        const match = /id="commit"[^>]*>>>\n([\s\S]*?)\n<<<END/.exec(user);
        return JSON.stringify({ explanation: `probably explains ${(match?.[1] ?? "").slice(0, 20)}` });
      },
    },
  };
}

describe("buildEchoes", () => {
  it("reuses cached echoes and recomputes on input change", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const sha = "a".repeat(40);
      const fake = inferredLlm();
      const run = (message: string, llmModel?: string) =>
        buildEchoes([item(sha, message)], undefined, cache, { llm: fake.client, llmModel }, { maxLlmChecks: 5 });

      const first = await run("alpha message here");
      expect(fake.calls).toHaveLength(1);
      expect(first.echoes[0]?.confidence).toBe("inferred");

      const second = await run("alpha message here");
      expect(fake.calls).toHaveLength(1);
      expect(second.echoes).toEqual(first.echoes);

      await run("alpha message changed");
      expect(fake.calls).toHaveLength(2);

      await run("alpha message changed", "other-model");
      expect(fake.calls).toHaveLength(3);
    } finally {
      cache.close();
    }
  });

  it("keys echoes by sources, diff, model and prompt versions", () => {
    const sha = "b".repeat(40);
    const sources = [{ id: "commit", kind: "commit-message", ref: sha, url: "https://example.test/commit", text: "hello world" }] as const;
    const meta = { prNumber: 12, issueNumbers: [3, 4], url: "https://example.test/pr/12" };
    const base = { sha, sources: [...sources], diff: "d", llm: "m", meta, scope: "local" };
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          sha,
          sources: [{ id: "commit", kind: "commit-message", ref: sha, url: "https://example.test/commit", text: "hello world" }],
          diff: "d",
          llm: "m",
          meta,
          scope: "local",
          prompt: ECHO_PROMPT_VERSION,
          rules: RULE_ORDER_VERSION,
        }),
      )
      .digest("hex");
    expect(echoInputKey(base)).toBe(expected);
    expect(echoInputKey({ ...base })).toBe(expected);
    expect(echoInputKey({ ...base, diff: "other" })).not.toBe(expected);
    expect(echoInputKey({ ...base, scope: "github.com/octo/lib" })).not.toBe(expected);
    expect(echoInputKey({ ...base, scope: "ghe.example.test/octo/lib" })).not.toBe(
      echoInputKey({ ...base, scope: "github.com/octo/lib" }),
    );
    expect(echoInputKey({ ...base, llm: "other" })).not.toBe(expected);
    expect(echoInputKey({ ...base, sources: [{ ...sources[0], ref: "other-ref" }] })).not.toBe(expected);
    expect(echoInputKey({ ...base, sources: [{ ...sources[0], url: "https://example.test/other" }] })).not.toBe(expected);
    expect(echoInputKey({ ...base, meta: { ...meta, prNumber: 13 } })).not.toBe(expected);
    expect(echoInputKey({ ...base, meta: { ...meta, issueNumbers: [5] } })).not.toBe(expected);
    expect(echoInputKey({ ...base, meta: { ...meta, url: "https://example.test/other" } })).not.toBe(expected);
    expect(
      echoInputKey({
        ...base,
        sources: [{ id: "commit", kind: "commit-message", ref: sha, text: "changed" }],
      }),
    ).not.toBe(expected);
  });

  it("gives the cap to the newest commits and upgrades the rest on warm runs", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const shas = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
      const items = [item(shas[0]!, "newest commit here"), item(shas[1]!, "middle commit here"), item(shas[2]!, "oldest commit here")];
      const fake = inferredLlm();

      const cold = await buildEchoes(items, undefined, cache, { llm: fake.client }, { maxLlmChecks: 1 });
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]).toContain("newest commit here");
      expect(cold.echoes.map((e) => e.confidence)).toEqual(["inferred", "said", "said"]);

      const warm = await buildEchoes(items, undefined, cache, { llm: fake.client }, { maxLlmChecks: 1 });
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]).toContain("middle commit here");
      expect(warm.echoes.map((e) => e.confidence)).toEqual(["inferred", "inferred", "said"]);

      const warmer = await buildEchoes(items, undefined, cache, { llm: fake.client }, { maxLlmChecks: 1 });
      expect(fake.calls).toHaveLength(3);
      expect(warmer.echoes.map((e) => e.confidence)).toEqual(["inferred", "inferred", "inferred"]);
      expect(warmer.warnings).toEqual([]);
    } finally {
      cache.close();
    }
  });

  it("does not cache failed or over-cap echoes", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      let calls = 0;
      const failing: LlmClient = {
        complete: async () => {
          calls += 1;
          throw new Error("LLM endpoint returned 401");
        },
      };
      const sha = "c".repeat(40);
      const first = await buildEchoes([item(sha, "some commit here")], undefined, cache, { llm: failing }, { maxLlmChecks: 5 });
      expect(calls).toBe(1);
      expect(first.echoes[0]?.confidence).toBe("said");
      expect(first.warnings).toEqual(["LLM unavailable for 1 commit: LLM endpoint returned 401"]);

      const second = await buildEchoes([item(sha, "some commit here")], undefined, cache, { llm: failing }, { maxLlmChecks: 5 });
      expect(calls).toBe(2);
      expect(second.echoes).toEqual(first.echoes);
      expect(second.warnings).toEqual(first.warnings);
    } finally {
      cache.close();
    }
  });

  it("assembles echoes in commit order when calls finish in reverse", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const shas = ["4".repeat(40), "5".repeat(40), "6".repeat(40)];
      const delays = [30, 20, 10];
      const client: LlmClient = {
        complete: async (_system: string, user: string) => {
          const index = shas.findIndex((sha) => user.includes(sha.slice(0, 4)));
          await new Promise((resolve) => setTimeout(resolve, delays[index] ?? 0));
          return JSON.stringify({ explanation: "probably async" });
        },
      };
      const items = shas.map((sha, i) => item(sha, `commit number ${i} here`));
      const { echoes } = await buildEchoes(items, undefined, cache, { llm: client }, { maxLlmChecks: 5 });
      expect(echoes.map((e) => e.sha)).toEqual(shas);
      expect(echoes.every((e) => e.confidence === "inferred")).toBe(true);
    } finally {
      cache.close();
    }
  });

  it("caches rule-order echoes when no LLM is configured", async () => {
    const home = tempDir("hades-home-");
    const repo = tempDir("hades-repo-");
    const { cache } = openCache(repo, { hadesHome: home });
    try {
      const sha = "d".repeat(40);
      const first = await buildEchoes([item(sha, "a plain commit here")], undefined, cache, { llm: null }, { maxLlmChecks: 5 });
      expect(first.warnings).toEqual([]);
      expect(first.echoes[0]?.confidence).toBe("said");
      const key = echoInputKey({
        sha,
        sources: collectSources(commit(sha, "a plain commit here"), undefined, undefined),
        diff: `diff ${sha.slice(0, 4)}`,
        llm: "none",
        meta: { issueNumbers: [] },
        scope: "local",
      });
      expect(cache.getEcho(sha, key)?.text).toBe(first.echoes[0]?.text);
    } finally {
      cache.close();
    }
  });

  it("reads the LLM from the environment, warning on partial settings", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const sha = "e".repeat(40);
      const empty = await buildEchoes([item(sha, "a plain commit here")], undefined, cache, { env: {} }, { maxLlmChecks: 5 });
      expect(empty.warnings).toEqual([]);
      expect(empty.echoes[0]?.confidence).toBe("said");

      const partial = await buildEchoes(
        [item(sha, "a plain commit here")],
        undefined,
        cache,
        { env: { HADES_LLM_BASE_URL: "http://localhost:9" } },
        { maxLlmChecks: 5 },
      );
      expect(partial.echoes[0]?.confidence).toBe("said");
      expect(partial.warnings).toEqual([
        "Missing LLM environment variable(s): HADES_LLM_API_KEY, HADES_LLM_MODEL",
      ]);
    } finally {
      cache.close();
    }
  });
});

const GITHUB_HOST = createFakeHost().host;
const GHE_HOST = createFakeHost(undefined, undefined, {
  name: "GitHub Enterprise (ghe.example.test)",
  host: "ghe.example.test",
  webUrl: "https://ghe.example.test",
}).host;

function review(id: number, body: string, createdAt = "2024-05-01T12:00:00Z"): HostReviewComment {
  return {
    id,
    url: `https://github.com/octo/lib/pull/7#discussion_r${id}`,
    path: "src/a.ts",
    body,
    createdAt,
  };
}

function context(overrides: Partial<CommitContext> = {}): CommitContext {
  return { reviewComments: [], issues: [], complete: true, ...overrides };
}

describe("versions and prompt", () => {
  it("uses prompt version 3 and rule-order version 3, and names review comments", () => {
    expect(ECHO_PROMPT_VERSION).toBe(3);
    expect(RULE_ORDER_VERSION).toBe(3);
    expect(echoSystemPrompt()).toContain("commits, pull requests, review comments and issues");
  });
});

describe("collectSources with review comments", () => {
  const sha = "a".repeat(40);

  it("adds review-<id> Sources after the issues, in the given order", () => {
    const ctx = context({
      pr: { kind: "pr", number: 7, url: "https://github.com/octo/lib/pull/7", merged: true, body: "pr body" },
      issues: [
        { number: 9, url: "https://github.com/octo/lib/issues/9", body: "nine" },
        { number: 3, url: "https://github.com/octo/lib/issues/3", body: "three" },
      ],
      reviewComments: [review(11, "first"), review(12, "second")],
    });
    const sources = collectSources(commit(sha, "a commit message"), ctx, GITHUB_HOST);
    expect(sources.map((s) => s.id)).toEqual(["commit", "pr", "issue-3", "issue-9", "review-11", "review-12"]);
    expect(sources[4]).toEqual({
      id: "review-11",
      kind: "review-comment",
      ref: "11",
      url: "https://github.com/octo/lib/pull/7#discussion_r11",
      text: "first",
    });
  });

  it("keeps only the first 5 review comments", () => {
    const comments = Array.from({ length: 8 }, (_, i) => review(100 + i, `comment ${i}`));
    const sources = collectSources(commit(sha, "a commit message"), context({ reviewComments: comments }), GITHUB_HOST);
    expect(MAX_REVIEW_SOURCES).toBe(5);
    expect(sources.map((s) => s.id)).toEqual([
      "commit",
      "review-100",
      "review-101",
      "review-102",
      "review-103",
      "review-104",
    ]);
  });

  it("takes the commit URL from the host: github.com and Enterprise", () => {
    expect(collectSources(commit(sha, "m"), undefined, GITHUB_HOST)[0]?.url).toBe(
      `https://github.com/octo/lib/commit/${sha}`,
    );
    expect(collectSources(commit(sha, "m"), undefined, GHE_HOST)[0]?.url).toBe(
      `https://ghe.example.test/octo/lib/commit/${sha}`,
    );
    expect(collectSources(commit(sha, "m"), undefined, undefined)[0]?.url).toBeUndefined();
  });

  it("makes the rule order try a review comment last", () => {
    const ctx = context({ reviewComments: [review(11, "rotate the key every week")] });
    const withMessage = collectSources(commit(sha, "a meaningful message"), ctx, undefined);
    expect(ruleOrderEcho(sha, withMessage, { issueNumbers: [] }).source?.kind).toBe("commit-message");

    const trivial = collectSources(commit(sha, "wip"), ctx, undefined);
    const echo = ruleOrderEcho(sha, trivial, { issueNumbers: [] });
    expect(echo.confidence).toBe("said");
    expect(echo.source).toMatchObject({ kind: "review-comment", ref: "11" });
    expect(echo.text).toBe("rotate the key every week");
  });
});

describe("buildEchoes with a host", () => {
  const sha = "f".repeat(40);

  it("limits the review comments in the LLM prompt to 5", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const fake = inferredLlm();
      const comments = Array.from({ length: 7 }, (_, i) => review(200 + i, `review text ${i}`));
      await buildEchoes(
        [item(sha, "a commit message here", context({ reviewComments: comments }))],
        GITHUB_HOST,
        cache,
        { llm: fake.client },
        { maxLlmChecks: 5 },
      );
      const prompt = fake.calls[0]!;
      const ids = [...prompt.matchAll(/id="(review-\d+)"/g)].map((m) => m[1]);
      expect(ids).toEqual(["review-200", "review-201", "review-202", "review-203", "review-204"]);
      expect(prompt).not.toContain("review-205");
    } finally {
      cache.close();
    }
  });

  it("uses the host's commit URL for an echo without a PR, github.com and Enterprise", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const github = await buildEchoes([item(sha, "a plain commit here")], GITHUB_HOST, cache, { llm: null }, { maxLlmChecks: 5 });
      expect(github.echoes[0]?.url).toBe(`https://github.com/octo/lib/commit/${sha}`);
      const ghe = await buildEchoes([item(sha, "a plain commit here")], GHE_HOST, cache, { llm: null }, { maxLlmChecks: 5 });
      expect(ghe.echoes[0]?.url).toBe(`https://ghe.example.test/octo/lib/commit/${sha}`);
      expect(ghe.echoes[0]?.source?.url).toBe(`https://ghe.example.test/octo/lib/commit/${sha}`);
    } finally {
      cache.close();
    }
  });

  it("keeps echoes of different hosts and projects apart in the cache", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const fake = inferredLlm();
      const run = (host: typeof GITHUB_HOST | undefined) =>
        buildEchoes([item(sha, "same commit text")], host, cache, { llm: fake.client }, { maxLlmChecks: 5 });
      await run(GITHUB_HOST);
      await run(GITHUB_HOST);
      expect(fake.calls).toHaveLength(1);
      await run(GHE_HOST);
      expect(fake.calls).toHaveLength(2);
      await run(createFakeHost(undefined, undefined, { project: "octo/other" }).host);
      expect(fake.calls).toHaveLength(3);
      await run(undefined);
      expect(fake.calls).toHaveLength(4);
    } finally {
      cache.close();
    }
  });

  it("recomputes echoes cached under the old prompt and rule-order versions", async () => {
    const home = tempDir("hades-home-");
    const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: home });
    try {
      const message = "an older cached commit";
      const sources = collectSources(commit(sha, message), undefined, GITHUB_HOST);
      const meta = { prNumber: undefined, issueNumbers: [] as number[], url: `https://github.com/octo/lib/commit/${sha}` };
      // The key a previous release computed: prompt 2, rules 1, no host scope.
      const oldKey = createHash("sha256")
        .update(
          JSON.stringify({
            sha,
            sources: sources.map((s) => ({ id: s.id, kind: s.kind, ref: s.ref, url: s.url, text: s.text })),
            diff: `diff ${sha.slice(0, 4)}`,
            llm: "none",
            meta,
            prompt: 2,
            rules: 1,
          }),
        )
        .digest("hex");
      cache.putEcho(sha, oldKey, { sha, issueNumbers: [], confidence: "said", text: "stale echo" });

      const result = await buildEchoes([item(sha, message)], GITHUB_HOST, cache, { llm: null }, { maxLlmChecks: 5 });
      expect(result.echoes[0]?.text).toBe(message);
      expect(result.echoes[0]?.text).not.toBe("stale echo");
    } finally {
      cache.close();
    }
  });
});
