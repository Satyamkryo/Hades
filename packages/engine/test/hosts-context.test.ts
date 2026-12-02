import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FoundBy, HistoryCommit } from "../src/ask/types.js";
import { openCache, type HistoryCache } from "../src/cache/store.js";
import { budgetWarning, gatherContext, type GatherContextOptions } from "../src/hosts/context.js";
import type {
  GitHost,
  HostIssue,
  HostPull,
  HostResult,
  HostReviewComment,
} from "../src/hosts/types.js";
import { createFakeHost } from "./helpers/fake-host.js";

const GHE_NAME = "GitHub Enterprise (ghe.example.test)";
const RATE_KEY = "host-rate-limited-until:github.com";
const SCOPE = { host: "github.com", project: "octo/lib" };
const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C3 = "3".repeat(40);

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

function withCache<T>(run: (cache: HistoryCache) => Promise<T>): Promise<T> {
  const { cache } = openCache(tempDir("hades-repo-"), { hadesHome: tempDir("hades-home-") });
  return run(cache).finally(() => cache.close());
}

function commit(sha: string, message: string, foundBy: FoundBy[]): HistoryCommit {
  return {
    sha,
    message,
    author: "a",
    date: "2024-01-01T00:00:00+00:00",
    diff: "",
    diffTruncated: false,
    foundBy,
  };
}

function pull(number: number, merged: boolean, body: string): HostPull {
  return { kind: "pr", number, url: `https://github.com/octo/lib/pull/${number}`, merged, body };
}

function issue(n: number): HostIssue {
  return { number: n, url: `https://github.com/octo/lib/issues/${n}`, body: `issue ${n}` };
}

function review(id: number, createdAt: string, body = `comment ${id}`): HostReviewComment {
  return {
    id,
    url: `https://github.com/octo/lib/pull/5#discussion_r${id}`,
    path: "src/a.ts",
    body,
    createdAt,
  };
}

// Newest first: C3 (file-log), C2 (blame), C1 (file-log).
function commits(): HistoryCommit[] {
  return [
    commit(C3, "tweak", ["file-log"]),
    commit(C2, "fix crash fixes #12", ["blame"]),
    commit(C1, "init", ["file-log"]),
  ];
}

function opts(overrides: Partial<GatherContextOptions> = {}): GatherContextOptions {
  return { maxRequests: 30, ttlMs: 86_400_000, now: () => 1_000_000, ...overrides };
}

/** A host whose answers come from the given functions; the rest answer "nothing here". */
function hostOf(
  over: Partial<Pick<GitHost, "commitPulls" | "reviewComments" | "issue">> & {
    name?: string;
    host?: string;
  } = {},
): GitHost {
  return {
    kind: "github",
    name: over.name ?? "GitHub",
    host: over.host ?? "github.com",
    project: "octo/lib",
    commitPulls: over.commitPulls ?? (() => Promise.resolve({ ok: true, data: [] })),
    reviewComments: over.reviewComments ?? (() => Promise.resolve({ ok: true, data: [] })),
    issue: over.issue ?? (() => Promise.resolve({ ok: false, kind: "not-found" })),
    pull: () => Promise.resolve({ ok: false, kind: "not-found" }),
    pullFilesPage: () => Promise.resolve({ ok: false, kind: "not-found" }),
    commitUrl: (sha) => `https://github.com/octo/lib/commit/${sha}`,
    pullUrl: (n) => `https://github.com/octo/lib/pull/${n}`,
  };
}

describe("gatherContext", () => {
  it("queries blame commits first and picks merged then lowest PRs with 3 issues", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({
        pulls: {
          [C2]: [pull(9, false, "unrelated"), pull(5, true, "also closes #13 and fixes #14\ncloses #15, fixes #16")],
          [C3]: [pull(7, false, "wip"), pull(3, false, "wip")],
        },
        comments: { 5: [review(51, "2024-02-01T00:00:00Z")], 3: [] },
        issues: { 12: issue(12), 13: issue(13), 14: issue(14), 15: issue(15) },
      });
      const result = await gatherContext(commits(), fake.host, cache, opts());

      expect(fake.calls.pulls).toEqual([C2, C3, C1]);
      expect(fake.calls.issues).toEqual([12, 13, 14]);
      // Review comments come last in the budget, one request per chosen PR.
      expect(fake.calls.comments).toEqual([5, 3]);
      expect(result.requests).toBe(8);
      expect(result.rateLimited).toBe(false);
      expect(result.warnings).toEqual([]);

      const c2 = result.byCommit.get(C2);
      expect(c2?.pr?.number).toBe(5);
      expect(c2?.issues.map((i) => i.number)).toEqual([12, 13, 14]);
      expect(c2?.reviewComments.map((c) => c.id)).toEqual([51]);
      expect(c2?.complete).toBe(true);

      const c3 = result.byCommit.get(C3);
      expect(c3?.pr?.number).toBe(3);
      expect(c3?.issues).toEqual([]);
      expect(c3?.reviewComments).toEqual([]);
      expect(c3?.complete).toBe(true);

      const c1 = result.byCommit.get(C1);
      expect(c1?.pr).toBeUndefined();
      expect(c1?.complete).toBe(true);
    }));

  it("still fetches message-linked issues when the commit has no PRs", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({ pulls: {}, comments: {}, issues: { 12: issue(12) } });
      const result = await gatherContext([commit(C2, "fix crash fixes #12", ["file-log"])], fake.host, cache, opts());
      expect(result.requests).toBe(2);
      const ctx = result.byCommit.get(C2);
      expect(ctx?.pr).toBeUndefined();
      expect(ctx?.issues.map((i) => i.number)).toEqual([12]);
      expect(ctx?.complete).toBe(true);
      expect(fake.calls.comments).toEqual([]);
      expect(result.warnings).toEqual([]);
    }));

  it("stops at the budget with one summary warning", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({
        pulls: { [C2]: [pull(5, true, "fixes #12")] },
        comments: {},
        issues: { 12: issue(12) },
      });
      const result = await gatherContext(commits(), fake.host, cache, opts({ maxRequests: 2 }));
      expect(result.requests).toBe(2);
      // C3 and C1 have no PR data; C2 has its PR and issue but no review comments yet.
      expect(result.warnings).toEqual([
        "GitHub request budget reached; 2 commits have no GitHub context; 1 more is missing review comments",
      ]);
      for (const sha of [C1, C2, C3]) {
        expect(result.byCommit.get(sha)?.complete).toBe(false);
      }
      expect(fake.calls.comments).toEqual([]);
    }));

  it("spends the budget on PRs and issues before any review comment", () =>
    withCache(async (cache) => {
      const order: string[] = [];
      const host = hostOf({
        commitPulls: (sha) => {
          order.push(`pulls:${sha === C2 ? "C2" : sha === C3 ? "C3" : "C1"}`);
          return Promise.resolve({ ok: true, data: sha === C1 ? [] : [pull(sha === C2 ? 5 : 3, true, "fixes #12")] });
        },
        issue: (n) => {
          order.push(`issue:${n}`);
          return Promise.resolve({ ok: true, data: issue(n) });
        },
        reviewComments: (n) => {
          order.push(`reviews:${n}`);
          return Promise.resolve({ ok: true, data: [] });
        },
      });
      const result = await gatherContext(commits(), host, cache, opts({ maxRequests: 6 }));
      expect(order).toEqual(["pulls:C2", "issue:12", "pulls:C3", "pulls:C1", "reviews:5", "reviews:3"]);
      expect(result.requests).toBe(6);
      expect(result.warnings).toEqual([]);
    }));

  it("marks a commit incomplete and counts it in the summary when its review comments are unreached", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({
        pulls: { [C2]: [pull(5, true, "x")], [C3]: [pull(3, true, "y")] },
        comments: { 5: [review(51, "2024-02-01T00:00:00Z")], 3: [review(31, "2024-02-01T00:00:00Z")] },
        issues: {},
      });
      // Pass 1 needs 4 requests (3 PR lists and issue 12); one more fits: reviews of PR 5 only.
      const result = await gatherContext(commits(), fake.host, cache, opts({ maxRequests: 5 }));
      expect(fake.calls.comments).toEqual([5]);
      expect(result.byCommit.get(C2)?.reviewComments.map((c) => c.id)).toEqual([51]);
      expect(result.byCommit.get(C2)?.complete).toBe(true);
      expect(result.byCommit.get(C3)?.reviewComments).toEqual([]);
      expect(result.byCommit.get(C3)?.complete).toBe(false);
      expect(result.byCommit.get(C1)?.complete).toBe(true);
      expect(result.warnings).toEqual(["GitHub request budget reached; 1 commit is missing review comments"]);
    }));

  it("does not call a commit with a found PR one without context when only reviews are cut", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({
        pulls: { [C1]: [pull(4, true, "x")], [C2]: [pull(5, true, "x")], [C3]: [pull(3, true, "y")] },
        comments: {},
        issues: {},
      });
      // Three PR lists and issue 12 fit; no request is left for any review comments.
      const result = await gatherContext(commits(), fake.host, cache, opts({ maxRequests: 4 }));
      expect(result.warnings).toEqual(["GitHub request budget reached; 3 commits are missing review comments"]);
      expect(result.warnings[0]).not.toContain("no GitHub context");
    }));

  it("fetches review comments once for a PR shared by two commits, sorted by date then id", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({
        pulls: { [C2]: [pull(5, true, "x")], [C3]: [pull(5, true, "x")] },
        comments: {
          5: [
            review(53, "2024-03-01T00:00:00Z"),
            review(52, "2024-02-01T00:00:00Z"),
            review(51, "2024-02-01T00:00:00Z"),
          ],
        },
        issues: {},
      });
      const result = await gatherContext(commits(), fake.host, cache, opts());
      expect(fake.calls.comments).toEqual([5]);
      for (const sha of [C2, C3]) {
        expect(result.byCommit.get(sha)?.reviewComments.map((c) => c.id)).toEqual([51, 52, 53]);
        expect(result.byCommit.get(sha)?.complete).toBe(true);
      }
      expect(result.requests).toBe(5);

      // The next Question reads reviews:5 from the cache.
      const warm = await gatherContext(commits(), fake.host, cache, opts());
      expect(warm.requests).toBe(0);
      expect(fake.calls.comments).toEqual([5]);
      expect(warm.byCommit.get(C2)?.reviewComments.map((c) => c.id)).toEqual([51, 52, 53]);
    }));

  it("caches a missing review list as empty, but not an error", () =>
    withCache(async (cache) => {
      const fake = createFakeHost(
        { pulls: { [C2]: [pull(5, true, "x")], [C3]: [pull(3, true, "y")] }, comments: {}, issues: {} },
        { comments: { 5: "not-found", 3: { error: "boom" } } },
      );
      const first = await gatherContext(commits(), fake.host, cache, opts());
      expect(first.warnings).toEqual(["GitHub request failed: boom"]);
      expect(first.byCommit.get(C2)?.reviewComments).toEqual([]);
      expect(first.byCommit.get(C2)?.complete).toBe(true);
      expect(first.byCommit.get(C3)?.complete).toBe(false);

      const second = await gatherContext(commits(), fake.host, cache, opts());
      expect(fake.calls.comments).toEqual([5, 3, 3]);
      expect(second.byCommit.get(C2)?.complete).toBe(true);
    }));

  it("uses a warm cache to reach further on the next Question", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({
        pulls: { [C2]: [pull(5, true, "fixes #12")] },
        comments: {},
        issues: { 12: issue(12) },
      });
      const cold = await gatherContext(commits(), fake.host, cache, opts({ maxRequests: 3 }));
      expect(cold.requests).toBe(3);
      expect(cold.byCommit.get(C2)?.complete).toBe(false);
      expect(cold.byCommit.get(C1)?.complete).toBe(false);

      const warm = await gatherContext(commits(), fake.host, cache, opts({ maxRequests: 3 }));
      expect(warm.requests).toBe(2);
      expect(warm.warnings).toEqual([]);
      for (const sha of [C1, C2, C3]) {
        expect(warm.byCommit.get(sha)?.complete).toBe(true);
      }
      expect(warm.byCommit.get(C2)?.issues.map((i) => i.number)).toEqual([12]);
    }));

  it("stops on a rate limit without further requests", () =>
    withCache(async (cache) => {
      const fake = createFakeHost({ pulls: {}, comments: {}, issues: {} }, { pulls: { [C2]: "rate-limited" } });
      const result = await gatherContext(commits(), fake.host, cache, opts());
      expect(result.rateLimited).toBe(true);
      expect(result.requests).toBe(1);
      expect(fake.calls.pulls).toHaveLength(1);
      expect(result.warnings).toEqual([`GitHub rate limit reached (resets at ${new Date(1_060_000).toISOString()})`]);
    }));

  it("reports the rate-limit reset time when given", () =>
    withCache(async (cache) => {
      const host = hostOf({
        commitPulls: () =>
          Promise.resolve({ ok: false, kind: "rate-limited", resetAt: "2030-01-01T00:00:00.000Z" }),
      });
      const result = await gatherContext(commits(), host, cache, opts());
      expect(result.warnings).toEqual(["GitHub rate limit reached (resets at 2030-01-01T00:00:00.000Z)"]);
    }));

  it("marks cached context incomplete when referenced issues are missing", () =>
    withCache(async (cache) => {
      const nowMs = 1_000_000;
      cache.putState(RATE_KEY, new Date(nowMs + 60_000).toISOString());
      cache.putHost(SCOPE, `pulls:${C2}`, { ok: true, data: [pull(5, true, "fixes #13")] }, nowMs);
      const cachedNotFound = await gatherContext(
        [commit(C2, "fix crash fixes #12", ["blame"])],
        createFakeHost().host,
        cache,
        opts({ now: () => nowMs }),
      );
      expect(cachedNotFound.byCommit.get(C2)?.complete).toBe(false);

      cache.putHost(SCOPE, "issue:12", { ok: false, kind: "not-found" }, nowMs);
      cache.putHost(SCOPE, "issue:13", { ok: true, data: issue(13) }, nowMs);
      cache.putHost(SCOPE, "reviews:5", { ok: true, data: [] }, nowMs);
      const cachedMiss = await gatherContext(
        [commit(C2, "fix crash fixes #12", ["blame"])],
        createFakeHost().host,
        cache,
        opts({ now: () => nowMs }),
      );
      expect(cachedMiss.requests).toBe(0);
      expect(cachedMiss.byCommit.get(C2)?.complete).toBe(true);
      expect(cachedMiss.byCommit.get(C2)?.issues.map((entry) => entry.number)).toEqual([13]);
    }));

  it("keeps cached issues after the request budget is exhausted", () =>
    withCache(async (cache) => {
      cache.putHost(SCOPE, "issue:13", { ok: true, data: issue(13) }, 1_000_000);
      cache.putHost(SCOPE, "issue:14", { ok: true, data: issue(14) }, 1_000_000);
      const fake = createFakeHost({
        pulls: { [C2]: [pull(5, true, "fixes #12; fixes #13; fixes #14")] },
        comments: {},
        issues: {},
      });
      const result = await gatherContext([commit(C2, "fix crash", ["blame"])], fake.host, cache, opts({ maxRequests: 1 }));
      expect(result.requests).toBe(1);
      expect(result.byCommit.get(C2)?.issues.map((entry) => entry.number)).toEqual([13, 14]);
      expect(result.byCommit.get(C2)?.complete).toBe(false);
      expect(fake.calls.issues).toEqual([]);
      expect(fake.calls.comments).toEqual([]);
    }));

  it("deduplicates error warnings and does not cache errors", () =>
    withCache(async (cache) => {
      const fake = createFakeHost(
        { pulls: {}, comments: {}, issues: {} },
        { pulls: { [C2]: { error: "boom" }, [C3]: { error: "boom" } } },
      );
      const first = await gatherContext(commits(), fake.host, cache, opts());
      expect(first.warnings).toEqual(["GitHub request failed: boom"]);
      expect(first.byCommit.get(C2)?.complete).toBe(false);
      expect(first.byCommit.get(C3)?.complete).toBe(false);
      expect(fake.calls.pulls.filter((sha) => sha === C2)).toHaveLength(1);

      // Error answers are not cached: the same SHAs are requested again.
      const second = await gatherContext(commits(), fake.host, cache, opts());
      expect(second.warnings).toEqual(["GitHub request failed: boom"]);
      expect(fake.calls.pulls.filter((sha) => sha === C2)).toHaveLength(2);
      expect(fake.calls.pulls.filter((sha) => sha === C3)).toHaveLength(2);
    }));

  it("serves cached answers until the TTL expires", () =>
    withCache(async (cache) => {
      let nowMs = 1_000_000;
      const o = opts({ ttlMs: 1000, now: () => nowMs });
      const fake = createFakeHost({
        pulls: { [C2]: [pull(5, true, "fixes #12")] },
        comments: {},
        issues: { 12: issue(12) },
      });
      const first = await gatherContext([commits()[1]!], fake.host, cache, o);
      expect(first.requests).toBe(3);

      nowMs += 999;
      const warm = await gatherContext([commits()[1]!], fake.host, cache, o);
      expect(warm.requests).toBe(0);
      expect(warm.byCommit.get(C2)?.complete).toBe(true);

      nowMs += 1;
      const expired = await gatherContext([commits()[1]!], fake.host, cache, o);
      expect(expired.requests).toBe(3);
    }));

  it("remembers a rate limit across Questions until it passes", () =>
    withCache(async (cache) => {
      let nowMs = 1_000_000;
      const resetAt = new Date(nowMs + 60_000).toISOString();
      let calls = 0;
      const host = hostOf({
        commitPulls: () => {
          calls += 1;
          return Promise.resolve<HostResult<HostPull[]>>(
            calls === 1 ? { ok: false, kind: "rate-limited", resetAt } : { ok: true, data: [] },
          );
        },
      });
      const o = (): GatherContextOptions => opts({ now: () => nowMs });

      const first = await gatherContext(commits(), host, cache, o());
      expect(first.rateLimited).toBe(true);
      expect(first.requests).toBe(1);
      expect(first.warnings).toEqual([`GitHub rate limit reached (resets at ${resetAt})`]);
      expect(cache.getState(RATE_KEY)).toBe(resetAt);

      const second = await gatherContext(commits(), host, cache, o());
      expect(second.requests).toBe(0);
      expect(calls).toBe(1);
      expect(second.rateLimited).toBe(true);
      expect(second.warnings).toEqual([`GitHub rate limit reached (resets at ${resetAt})`]);
      for (const sha of [C1, C2, C3]) {
        expect(second.byCommit.get(sha)?.complete).toBe(false);
      }

      nowMs += 61_000;
      const third = await gatherContext(commits(), host, cache, o());
      expect(third.rateLimited).toBe(false);
      expect(third.warnings).toEqual([]);
      expect(calls).toBeGreaterThan(1);
      for (const sha of [C1, C2, C3]) {
        expect(third.byCommit.get(sha)?.complete).toBe(true);
      }
    }));

  it("remembers a rate limit for at least one minute without a reset time", () =>
    withCache(async (cache) => {
      const o = opts();
      let calls = 0;
      const host = hostOf({
        commitPulls: () => {
          calls += 1;
          return Promise.resolve({ ok: false, kind: "rate-limited" });
        },
      });
      const first = await gatherContext(commits(), host, cache, o);
      const fallbackResetAt = new Date(o.now() + 60_000).toISOString();
      expect(first.warnings).toEqual([`GitHub rate limit reached (resets at ${fallbackResetAt})`]);
      expect(Date.parse(cache.getState(RATE_KEY) ?? "")).toBeGreaterThanOrEqual(o.now() + 60_000);
      const second = await gatherContext(commits(), host, cache, o);
      expect(second.rateLimited).toBe(true);
      expect(second.requests).toBe(0);
      expect(calls).toBe(1);
    }));

  it("stops the run on an issue rate limit, and asks for no review comments", () =>
    withCache(async (cache) => {
      const fake = createFakeHost(
        { pulls: { [C2]: [pull(5, true, "fixes #12")] }, comments: {}, issues: { 12: issue(12) } },
        { issues: { 12: "rate-limited" } },
      );
      const result = await gatherContext(commits(), fake.host, cache, opts());
      expect(result.rateLimited).toBe(true);
      expect(result.warnings).toEqual([`GitHub rate limit reached (resets at ${new Date(1_060_000).toISOString()})`]);
      expect(result.requests).toBe(2);
      expect(fake.calls.issues).toEqual([12]);
      expect(fake.calls.pulls).toEqual([C2]);
      expect(fake.calls.comments).toEqual([]);
      expect(result.byCommit.get(C2)?.complete).toBe(false);
    }));

  it("stops on a rate limit in the review pass", () =>
    withCache(async (cache) => {
      const fake = createFakeHost(
        { pulls: { [C2]: [pull(5, true, "x")], [C3]: [pull(3, true, "y")] }, comments: {}, issues: {} },
        { comments: { 5: "rate-limited" } },
      );
      const result = await gatherContext(commits(), fake.host, cache, opts());
      expect(result.rateLimited).toBe(true);
      expect(fake.calls.comments).toEqual([5]);
      expect(result.warnings).toEqual([`GitHub rate limit reached (resets at ${new Date(1_060_000).toISOString()})`]);
      expect(result.byCommit.get(C2)?.complete).toBe(false);
      expect(result.byCommit.get(C3)?.complete).toBe(false);
      expect(cache.getState(RATE_KEY)).toBe(new Date(1_060_000).toISOString());
    }));
});

describe("gatherContext with several hosts", () => {
  const enterprise = (): { host: GitHost; calls: string[] } => {
    const calls: string[] = [];
    const host = hostOf({
      name: GHE_NAME,
      host: "ghe.example.test",
      commitPulls: (sha) => {
        calls.push(sha);
        return Promise.resolve({ ok: true, data: [] });
      },
    });
    return { host, calls };
  };

  const gheHost = (
    over: Partial<Pick<GitHost, "commitPulls" | "reviewComments" | "issue">>,
  ): GitHost => hostOf({ name: GHE_NAME, host: "ghe.example.test", ...over });

  it("names the host in a rate-limit warning", () =>
    withCache(async (cache) => {
      const host = gheHost({
        commitPulls: () => Promise.resolve({ ok: false, kind: "rate-limited", resetAt: "2030-01-01T00:00:00.000Z" }),
      });
      const result = await gatherContext(commits(), host, cache, opts());
      expect(result.warnings).toEqual([`${GHE_NAME} rate limit reached (resets at 2030-01-01T00:00:00.000Z)`]);
    }));

  it("names the host in an error warning", () =>
    withCache(async (cache) => {
      const host = gheHost({ commitPulls: () => Promise.resolve({ ok: false, kind: "error", message: "boom" }) });
      const result = await gatherContext([commit(C1, "init", [])], host, cache, opts());
      expect(result.warnings).toEqual([`${GHE_NAME} request failed: boom`]);
    }));

  it("names the host in the budget summary", () =>
    withCache(async (cache) => {
      const host = gheHost({ commitPulls: () => Promise.resolve({ ok: true, data: [pull(5, true, "x")] }) });
      const result = await gatherContext(commits(), host, cache, opts({ maxRequests: 1 }));
      expect(result.warnings).toEqual([
        `${GHE_NAME} request budget reached; 2 commits have no ${GHE_NAME} context; 1 more is missing review comments`,
      ]);
    }));

  it("keeps a rate limit on one host from stopping reads from another", () =>
    withCache(async (cache) => {
      const github = createFakeHost({ pulls: {}, comments: {}, issues: {} }, { pulls: { [C2]: "rate-limited" } });
      const first = await gatherContext(commits(), github.host, cache, opts());
      expect(first.rateLimited).toBe(true);
      expect(cache.getState("host-rate-limited-until:github.com")).toBeDefined();
      expect(cache.getState("host-rate-limited-until:ghe.example.test")).toBeUndefined();

      const ghe = enterprise();
      const second = await gatherContext(commits(), ghe.host, cache, opts());
      expect(second.rateLimited).toBe(false);
      expect(ghe.calls).toEqual([C2, C3, C1]);
      expect(second.warnings).toEqual([]);

      // github.com is still limited for the same cache.
      const third = await gatherContext(commits(), github.host, cache, opts());
      expect(third.rateLimited).toBe(true);
      expect(third.requests).toBe(0);
    }));

  it("keeps cached answers of two hosts and two projects apart", () =>
    withCache(async (cache) => {
      const github = createFakeHost({ pulls: { [C2]: [pull(5, true, "x")] }, comments: {}, issues: {} });
      await gatherContext(commits(), github.host, cache, opts());
      expect(github.calls.pulls).toEqual([C2, C3, C1]);

      const ghe = enterprise();
      await gatherContext(commits(), ghe.host, cache, opts());
      expect(ghe.calls).toEqual([C2, C3, C1]);

      const sibling = createFakeHost(
        { pulls: {}, comments: {}, issues: {} },
        {},
        { project: "octo/other" },
      );
      await gatherContext(commits(), sibling.host, cache, opts());
      expect(sibling.calls.pulls).toEqual([C2, C3, C1]);

      // The first host is still fully cached.
      const again = await gatherContext(commits(), github.host, cache, opts());
      expect(again.requests).toBe(0);
    }));
});

describe("budgetWarning", () => {
  it("joins the parts with a semicolon and says more after the first", () => {
    expect(budgetWarning("GitHub", { noContext: 4, missingReviews: 2, missingIssues: 0 })).toBe(
      "GitHub request budget reached; 4 commits have no GitHub context; 2 more are missing review comments",
    );
    expect(budgetWarning("GitHub", { noContext: 1, missingReviews: 1, missingIssues: 1 })).toBe(
      "GitHub request budget reached; 1 commit has no GitHub context; 1 more is missing review comments; 1 more is missing linked issues",
    );
  });

  it("leaves out empty parts and says nothing when nothing is missing", () => {
    expect(budgetWarning("GitHub", { noContext: 0, missingReviews: 71, missingIssues: 0 })).toBe(
      "GitHub request budget reached; 71 commits are missing review comments",
    );
    expect(budgetWarning("GitHub", { noContext: 0, missingReviews: 0, missingIssues: 0 })).toBeUndefined();
  });
});
