import fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readHostSettings } from "../src/hosts/config.js";
import { createHost } from "../src/hosts/create.js";
import { createGithubHost } from "../src/hosts/github.js";
import { parseRemote } from "../src/hosts/remote.js";
import type { GitHost, HostPull, HostResult, RemoteTarget } from "../src/hosts/types.js";

const SHA = "a".repeat(40);

const GITHUB_TARGET: RemoteTarget = {
  kind: "github",
  host: "github.com",
  baseUrl: "https://api.github.com",
  webUrl: "https://github.com",
  project: "octo/lib",
};
const GHE_TARGET: RemoteTarget = {
  kind: "github",
  host: "ghe.example.test",
  baseUrl: "https://ghe.example.test/api/v3",
  webUrl: "https://ghe.example.test",
  project: "octo/lib",
};
const GHE_NAME = "GitHub Enterprise (ghe.example.test)";

interface Seen {
  url: string;
  init: RequestInit;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

/** A GitHub host whose fetch is `handler`; every request is recorded in `seen`. */
function hostWith(
  handler: Handler,
  options: { token?: string; timeoutMs?: number; target?: RemoteTarget; name?: string } = {},
): { host: GitHost; seen: Seen[] } {
  const seen: Seen[] = [];
  const target = options.target ?? GITHUB_TARGET;
  const host = createGithubHost(target, {
    ...(options.token !== undefined ? { token: options.token } : {}),
    timeoutMs: options.timeoutMs ?? 10_000,
    name: options.name ?? (target === GHE_TARGET ? GHE_NAME : "GitHub"),
    fetch: ((url: unknown, init: unknown) => {
      seen.push({ url: String(url), init: (init ?? {}) as RequestInit });
      return Promise.resolve(handler(String(url), (init ?? {}) as RequestInit));
    }) as typeof fetch,
  });
  return { host, seen };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fullPull(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    number: 7,
    html_url: "https://github.com/octo/lib/pull/7",
    body: "fixes the bug",
    user: { login: "octo", id: 1 },
    head: { sha: SHA },
    base: { ref: "main" },
    extra_unrelated_field: [1, 2, 3],
    ...overrides,
  };
}

function authOf(seen: Seen): string | undefined {
  return (seen.init.headers as Record<string, string>)["Authorization"];
}

describe("createGithubHost", () => {
  it("describes itself and builds links from the web base", () => {
    const { host } = hostWith(() => jsonResponse([]));
    expect(host).toMatchObject({ kind: "github", name: "GitHub", host: "github.com", project: "octo/lib" });
    expect(host.commitUrl(SHA)).toBe(`https://github.com/octo/lib/commit/${SHA}`);
    expect(host.pullUrl(7)).toBe("https://github.com/octo/lib/pull/7");

    const ghe = hostWith(() => jsonResponse([]), { target: GHE_TARGET }).host;
    expect(ghe).toMatchObject({ name: GHE_NAME, host: "ghe.example.test" });
    expect(ghe.commitUrl(SHA)).toBe(`https://ghe.example.test/octo/lib/commit/${SHA}`);
    expect(ghe.pullUrl(7)).toBe("https://ghe.example.test/octo/lib/pull/7");
  });

  it("has no write method", () => {
    const { host } = hostWith(() => jsonResponse([]));
    expect(Object.keys(host).sort()).toEqual(
      [
        "authenticated",
        "commitPulls",
        "commitUrl",
        "host",
        "issue",
        "kind",
        "name",
        "project",
        "pull",
        "pullFilesPage",
        "pullUrl",
        "reviewComments",
      ].sort(),
    );
  });

  it("sends GET requests with pinned headers and the token only in Authorization", async () => {
    const { host, seen } = hostWith(() => jsonResponse([]), { token: "secret-token-123" });
    expect(await host.commitPulls(SHA)).toEqual({ ok: true, data: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`https://api.github.com/repos/octo/lib/commits/${SHA}/pulls`);
    expect(seen[0]?.init.method).toBe("GET");
    expect(seen[0]?.init.redirect).toBe("manual");
    const headers = seen[0]?.init.headers as Record<string, string>;
    expect(headers["Accept"]).toBe("application/vnd.github+json");
    expect(headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
    expect(headers["User-Agent"]).toBe("hades-engine");
    expect(headers["Authorization"]).toBe("Bearer secret-token-123");
  });

  it("requests the three endpoints under the API base, each segment URL-encoded", async () => {
    const odd: RemoteTarget = { ...GHE_TARGET, project: "my org/lib x" };
    const { host, seen } = hostWith(() => jsonResponse([]), { target: odd });
    await host.commitPulls("a/b");
    await host.reviewComments(7);
    await host.issue(9);
    expect(seen.map((s) => s.url)).toEqual([
      "https://ghe.example.test/api/v3/repos/my%20org/lib%20x/commits/a%2Fb/pulls",
      "https://ghe.example.test/api/v3/repos/my%20org/lib%20x/pulls/7/comments?per_page=100",
      "https://ghe.example.test/api/v3/repos/my%20org/lib%20x/issues/9",
    ]);
  });

  it("omits Authorization without a token or with a blank one", async () => {
    for (const token of [undefined, "", "   "]) {
      const { host, seen } = hostWith(
        () => jsonResponse({ number: 1, html_url: "u", body: null }),
        token === undefined ? {} : { token },
      );
      await host.issue(1);
      expect("Authorization" in (seen[0]?.init.headers as Record<string, string>)).toBe(false);
    }
  });

  it("parses merge state from merged_at and always sets kind pr", async () => {
    const { host } = hostWith(() =>
      jsonResponse([
        fullPull({ number: 7, merged_at: "2024-05-01T12:00:00Z" }),
        fullPull({ number: 9, merged_at: null, body: null }),
      ]),
    );
    expect(await host.commitPulls(SHA)).toEqual({
      ok: true,
      data: [
        {
          kind: "pr",
          number: 7,
          url: "https://github.com/octo/lib/pull/7",
          merged: true,
          body: "fixes the bug",
        },
        {
          kind: "pr",
          number: 9,
          url: "https://github.com/octo/lib/pull/7",
          merged: false,
          body: "",
        } satisfies HostPull,
      ],
    });
  });

  it("treats a missing merged_at as a schema error", async () => {
    const { merged_at: _dropped, ...withoutMergedAt } = fullPull({ number: 7 });
    void _dropped;
    const { host } = hostWith(() => jsonResponse([withoutMergedAt]));
    const result = await host.commitPulls(SHA);
    expect(result).toEqual({ ok: false, kind: "error", message: "GitHub response had an unexpected shape" });
  });

  it("maps 404 and 422 to not-found", async () => {
    expect(await hostWith(() => new Response("nope", { status: 404 })).host.commitPulls(SHA)).toEqual({
      ok: false,
      kind: "not-found",
    });
    expect(await hostWith(() => new Response("nope", { status: 422 })).host.issue(1)).toEqual({
      ok: false,
      kind: "not-found",
    });
  });

  it("detects rate limits from headers and bodies", async () => {
    const limited = hostWith(() =>
      jsonResponse({ message: "ignored" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "2000000000",
      }),
    ).host;
    expect(await limited.commitPulls(SHA)).toEqual({
      ok: false,
      kind: "rate-limited",
      resetAt: new Date(2000000000 * 1000).toISOString(),
    });

    const retry = hostWith(() => jsonResponse({ message: "x" }, 429, { "retry-after": "120" })).host;
    const second = await retry.issue(1);
    expect(second.ok).toBe(false);
    if (!second.ok && second.kind === "rate-limited" && second.resetAt !== undefined) {
      expect(Math.abs(Date.parse(second.resetAt) - (Date.now() + 120_000))).toBeLessThan(60_000);
    } else {
      expect.unreachable();
    }

    const body = hostWith(() => jsonResponse({ message: "API rate limit exceeded" }, 403)).host;
    expect(await body.issue(2)).toEqual({ ok: false, kind: "rate-limited" });
  });

  it("uses retry-after for secondary limits and waits for both primary delays", async () => {
    vi.spyOn(Date, "now").mockReturnValue(2_000_000_000_000);
    const secondary = hostWith(() =>
      jsonResponse({ message: "secondary rate limit" }, 429, {
        "x-ratelimit-remaining": "10",
        "x-ratelimit-reset": "2000000240",
        "retry-after": "120",
      }),
    ).host;
    expect(await secondary.issue(1)).toEqual({
      ok: false,
      kind: "rate-limited",
      resetAt: new Date(2_000_000_120_000).toISOString(),
    });
    const primary = hostWith(() =>
      jsonResponse({ message: "primary rate limit" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "2000000240",
        "retry-after": "120",
      }),
    ).host;
    expect(await primary.issue(2)).toEqual({
      ok: false,
      kind: "rate-limited",
      resetAt: new Date(2_000_000_240_000).toISOString(),
    });
  });

  it("treats other statuses as errors that name the adapter", async () => {
    const result = await hostWith(() => new Response("boom", { status: 401 })).host.issue(1);
    expect(result).toEqual({ ok: false, kind: "error", message: "GitHub request failed with status 401: boom" });
    const ghe = await hostWith(() => new Response("boom", { status: 500 }), { target: GHE_TARGET }).host.issue(1);
    expect(ghe).toMatchObject({ kind: "error", message: expect.stringContaining(GHE_NAME) });
  });

  it("redacts the token from messages", async () => {
    const failing = hostWith(() => new Response("token secret-token-123 leaked", { status: 500 }), {
      token: "secret-token-123",
    }).host;
    const result = await failing.issue(1);
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "error") {
      expect(result.message).not.toContain("secret-token-123");
      expect(result.message).toContain("***");
    } else {
      expect.unreachable();
    }

    const thrown = await hostWith(() => Promise.reject(new Error("net secret-token-123 down")), {
      token: "secret-token-123",
    }).host.issue(2);
    expect(thrown.ok).toBe(false);
    if (!thrown.ok && thrown.kind === "error") {
      expect(thrown.message).not.toContain("secret-token-123");
    } else {
      expect.unreachable();
    }
  });

  it("turns a timeout into a failed call, not a hang", async () => {
    const { host } = hostWith(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation timed out", "TimeoutError")),
          );
        }),
      { timeoutMs: 30 },
    );
    const result = await host.commitPulls(SHA);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ kind: "error" });
  });

  it("uses the global fetch at call time when none is injected", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", (url: unknown) => {
      seen.push(String(url));
      return Promise.resolve(jsonResponse([]));
    });
    const host = createGithubHost(GITHUB_TARGET, { timeoutMs: 1000, name: "GitHub" });
    expect(await host.commitPulls(SHA)).toEqual({ ok: true, data: [] });
    expect(seen).toEqual([`https://api.github.com/repos/octo/lib/commits/${SHA}/pulls`]);
  });
});

describe("redirects", () => {
  function redirecting(chain: Response[], token?: string): { host: GitHost; seen: Seen[] } {
    let i = 0;
    return hostWith(() => chain[i++] ?? jsonResponse([]), token === undefined ? {} : { token });
  }
  const moved = (location: string | null, status = 301): Response =>
    new Response(null, { status, headers: location === null ? {} : { location } });

  it("follows relative and same-origin absolute locations and keeps the token on that origin", async () => {
    const { host, seen } = redirecting(
      [moved("/repositories/1/commits/x/pulls"), moved("https://api.github.com/second"), jsonResponse([])],
      "tok-1",
    );
    expect(await host.commitPulls(SHA)).toEqual({ ok: true, data: [] });
    expect(seen.map((s) => s.url)).toEqual([
      `https://api.github.com/repos/octo/lib/commits/${SHA}/pulls`,
      "https://api.github.com/repositories/1/commits/x/pulls",
      "https://api.github.com/second",
    ]);
    expect(seen.map(authOf)).toEqual(["Bearer tok-1", "Bearer tok-1", "Bearer tok-1"]);
    expect(seen.every((s) => s.init.method === "GET" && s.init.redirect === "manual")).toBe(true);
  });

  it("allows 3 redirects and rejects the 4th without naming a URL", async () => {
    const three = redirecting([moved("/a"), moved("/b"), moved("/c"), jsonResponse([])]);
    expect(await three.host.commitPulls(SHA)).toEqual({ ok: true, data: [] });
    expect(three.seen).toHaveLength(4);

    const four = redirecting([moved("/a"), moved("/b"), moved("/c"), moved("/d"), jsonResponse([])]);
    expect(await four.host.commitPulls(SHA)).toEqual({
      ok: false,
      kind: "error",
      message: "GitHub request redirected too many times (status 301)",
    });
    expect(four.seen).toHaveLength(4);
  });

  it("rejects another origin before sending anything there", async () => {
    for (const location of [
      "https://evil.example.test/x",
      "http://api.github.com/x",
      "https://api.github.com:8443/x",
      "https://api.github.com.evil.test/x",
    ]) {
      const { host, seen } = redirecting([moved(location, 302)], "tok-1");
      const result = await host.commitPulls(SHA);
      expect(result).toEqual({
        ok: false,
        kind: "error",
        message: "GitHub request redirected to another host (status 302)",
      });
      expect(seen).toHaveLength(1);
    }
  });

  it("rejects a redirect without a usable location, naming only the status", async () => {
    for (const response of [moved(null, 302), moved("http://[bad", 307)]) {
      const { host } = redirecting([response]);
      const result = await host.commitPulls(SHA);
      expect(result).toMatchObject({ ok: false, kind: "error" });
      if (!result.ok && result.kind === "error") {
        expect(result.message).toMatch(/^GitHub request failed with status 30[27] \(redirect without a location\)$/);
      }
    }
  });

  it("does not treat 304 as a redirect target problem", async () => {
    const { host } = redirecting([new Response(null, { status: 304 })]);
    // 304 has no location: it is reported as a redirect without a location, never followed.
    expect(await host.commitPulls(SHA)).toMatchObject({ ok: false, kind: "error" });
  });
});

describe("review comments", () => {
  const comment = (id: number, p: string, body: string | null): Record<string, unknown> => ({
    id,
    html_url: `https://github.com/octo/lib/pull/7#discussion_r${id}`,
    path: p,
    body,
    created_at: "2024-05-01T12:00:00Z",
  });

  it("maps comments and drops Secret-file and empty ones", async () => {
    const { host } = hostWith(() =>
      jsonResponse([
        comment(1, "src/a.ts", "use a retry"),
        comment(2, ".env", "rotate this"),
        comment(3, "deploy/.env.production", "and this"),
        comment(4, "src/a.ts", ""),
        comment(5, "src/a.ts", "  \n"),
        comment(6, "src/a.ts", null),
        comment(7, "keys/server.pem", "private key?"),
      ]),
    );
    expect(await host.reviewComments(7)).toEqual({
      ok: true,
      data: [
        {
          id: 1,
          url: "https://github.com/octo/lib/pull/7#discussion_r1",
          path: "src/a.ts",
          body: "use a retry",
          createdAt: "2024-05-01T12:00:00Z",
        },
      ],
    });
  });

  it("passes failures through unchanged", async () => {
    expect(await hostWith(() => new Response("x", { status: 404 })).host.reviewComments(7)).toEqual({
      ok: false,
      kind: "not-found",
    });
  });

  it("treats a comment without a path as a schema error", async () => {
    const { path: _p, ...noPath } = comment(1, "a", "b");
    void _p;
    const result = await hostWith(() => jsonResponse([noPath])).host.reviewComments(7);
    expect(result).toMatchObject({ ok: false, kind: "error" });
  });
});

// ---------------------------------------------------------------------------------------
// Recorded and hand-written fixtures, replayed against both bases.
// ---------------------------------------------------------------------------------------

interface Exchange {
  path: string;
  status: number;
  headers: Record<string, string>;
  body?: unknown;
  bodyText?: string;
}
interface Fixture {
  description: string;
  call: "commitPulls" | "reviewComments" | "issue";
  arg: string | number;
  project: string;
  exchanges: Exchange[];
}
interface LoadedFixture {
  name: string;
  dir: string;
  fixture: Fixture;
}

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures", "github");

function loadFixtures(): LoadedFixture[] {
  const loaded: LoadedFixture[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      // `pull*.json` fixtures (pull request details and files) are replayed by
      // hosts-github-pulls.test.ts, which has its own call types.
      else if (entry.name.endsWith(".json") && !entry.name.startsWith("pull")) {
        loaded.push({
          name: entry.name.replace(/\.json$/, ""),
          dir: path.relative(FIXTURE_ROOT, dir).split(path.sep).join("/"),
          fixture: JSON.parse(readFileSync(full, "utf8")) as Fixture,
        });
      }
    }
  };
  walk(FIXTURE_ROOT);
  return loaded;
}

const FIXTURES = loadFixtures();

interface Replay {
  host: GitHost;
  seen: Seen[];
}

/** Serve a fixture's exchanges for `base`: each URL is the base plus the exchange path. */
function replay(loaded: LoadedFixture, target: RemoteTarget, token: string | undefined): Replay {
  const served = new Map<string, Exchange>();
  for (const exchange of loaded.fixture.exchanges) served.set(`${target.baseUrl}${exchange.path}`, exchange);
  const seen: Seen[] = [];
  const host = createGithubHost(
    { ...target, project: loaded.fixture.project },
    {
      ...(token !== undefined ? { token } : {}),
      timeoutMs: 10_000,
      name: target === GHE_TARGET ? GHE_NAME : "GitHub",
      fetch: ((url: unknown, init: unknown) => {
        seen.push({ url: String(url), init: (init ?? {}) as RequestInit });
        const exchange = served.get(String(url));
        if (exchange === undefined) {
          return Promise.resolve(new Response("unexpected request", { status: 599 }));
        }
        const headers = Object.fromEntries(
          Object.entries(exchange.headers).map(([k, v]) => [k, v.replaceAll("{api}", target.baseUrl)]),
        );
        const text = exchange.bodyText ?? (exchange.body === undefined ? null : JSON.stringify(exchange.body));
        return Promise.resolve(new Response(text, { status: exchange.status, headers }));
      }) as typeof fetch,
    },
  );
  return { host, seen };
}

function runCall(host: GitHost, fixture: Fixture): Promise<HostResult<unknown>> {
  switch (fixture.call) {
    case "commitPulls":
      return host.commitPulls(String(fixture.arg));
    case "reviewComments":
      return host.reviewComments(Number(fixture.arg));
    case "issue":
      return host.issue(Number(fixture.arg));
  }
}

type Check = (result: HostResult<unknown>, seen: Seen[], loaded: LoadedFixture, target: RemoteTarget) => void;

const errorMessage = (result: HostResult<unknown>): string =>
  !result.ok && result.kind === "error" ? result.message : "";

const CHECKS: Record<string, Check> = {
  "recorded/api.github.com/commit-pulls": (result, _seen, _l, target) => {
    expect(result.ok).toBe(true);
    const data = (result as { data: HostPull[] }).data;
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ kind: "pr", number: 3174, merged: true });
    expect(data[0]?.body).toContain("Fixes incorrect timezone offsets");
    expect(data[0]?.url.startsWith(`https://github.com/`)).toBe(true);
    void target;
  },
  "recorded/ghe.example.test/commit-pulls": (result) => {
    const data = (result as { data: HostPull[] }).data;
    expect(data[0]).toMatchObject({ kind: "pr", number: 3174, merged: true });
    expect(data[0]?.url).toBe("https://ghe.example.test/iamkun/dayjs/pull/3174");
  },
  "recorded/api.github.com/issue": (result) => {
    expect(result).toMatchObject({ ok: true, data: { number: 1260, url: "https://github.com/iamkun/dayjs/issues/1260" } });
  },
  "recorded/ghe.example.test/issue": (result) => {
    expect(result).toMatchObject({ ok: true, data: { number: 1260, url: "https://ghe.example.test/iamkun/dayjs/issues/1260" } });
  },
  "recorded/api.github.com/review-comments": (result) => {
    const data = (result as { data: { id: number; path: string; url: string; body: string }[] }).data;
    expect(data.map((c) => c.id)).toEqual([4683099216, 4683106164]);
    expect(data.every((c) => c.path === "src/locale/si.js" && c.body.trim() !== "")).toBe(true);
    expect(data[0]?.url.startsWith("https://github.com/iamkun/dayjs/pull/3267")).toBe(true);
  },
  "recorded/ghe.example.test/review-comments": (result) => {
    const data = (result as { data: { id: number; url: string }[] }).data;
    expect(data.map((c) => c.id)).toEqual([4683099216, 4683106164]);
    expect(data[0]?.url.startsWith("https://ghe.example.test/iamkun/dayjs/pull/3267")).toBe(true);
  },
  "hand-written/rate-limit": (result) => {
    expect(result).toEqual({
      ok: false,
      kind: "rate-limited",
      resetAt: new Date(2000000000 * 1000).toISOString(),
    });
  },
  "hand-written/not-found": (result) => expect(result).toEqual({ ok: false, kind: "not-found" }),
  "hand-written/unprocessable": (result) => expect(result).toEqual({ ok: false, kind: "not-found" }),
  "hand-written/redirect-same-origin": (result, seen, _l, target) => {
    expect(result).toEqual({ ok: true, data: [] });
    expect(seen.map((s) => s.url)).toEqual([
      `${target.baseUrl}/repos/octo/lib/commits/${SHA}/pulls`,
      `${target.baseUrl}/repositories/12345/commits/${SHA}/pulls`,
    ]);
  },
  "hand-written/redirect-cross-origin": (result, seen) => {
    expect(errorMessage(result)).toMatch(/redirected to another host \(status 302\)$/);
    expect(errorMessage(result)).not.toContain("other.example.test");
    expect(seen).toHaveLength(1);
  },
  "hand-written/redirect-without-location": (result, seen) => {
    expect(errorMessage(result)).toMatch(/failed with status 302 \(redirect without a location\)$/);
    expect(seen).toHaveLength(1);
  },
  "hand-written/redirect-3-hops": (result, seen) => {
    expect(result).toEqual({ ok: true, data: [] });
    expect(seen).toHaveLength(4);
  },
  "hand-written/redirect-4-hops": (result, seen) => {
    expect(errorMessage(result)).toMatch(/redirected too many times \(status 301\)$/);
    expect(seen).toHaveLength(4);
  },
  "hand-written/invalid-json": (result) => {
    expect(errorMessage(result)).toMatch(/response was not JSON$/);
  },
  "hand-written/review-comment-secret-file": (result) => {
    const data = (result as { data: { id: number; path: string }[] }).data;
    expect(data.map((c) => c.id)).toEqual([103]);
    expect(data.some((c) => c.path.includes(".env"))).toBe(false);
  },
  "hand-written/review-comment-empty-body": (result) => {
    const data = (result as { data: { id: number }[] }).data;
    expect(data.map((c) => c.id)).toEqual([204]);
  },
};

describe("fixture replay", () => {
  it("has a check for every fixture, and a fixture for every check", () => {
    const names = FIXTURES.map((f) => `${f.dir}/${f.name}`).sort();
    expect(names).toEqual(Object.keys(CHECKS).sort());
  });

  it("records no token, cookie or authorization header", () => {
    const text = readdirSync(FIXTURE_ROOT, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => readFileSync(path.join(e.parentPath, e.name), "utf8"))
      .join("\n");
    expect(text).not.toMatch(/ghp_|gho_|ghs_|github_pat_|authorization|set-cookie|"cookie|bearer/i);
  });

  const bases: [string, RemoteTarget, string, string][] = [
    ["github.com", GITHUB_TARGET, "tok-github-AAA", "tok-enterprise-BBB"],
    ["GitHub Enterprise", GHE_TARGET, "tok-enterprise-BBB", "tok-github-AAA"],
  ];

  describe.each(bases)("against %s", (_label, target, ownToken, otherToken) => {
    for (const loaded of FIXTURES) {
      const key = `${loaded.dir}/${loaded.name}`;

      it(`${key}: result and request URLs`, async () => {
        const { host, seen } = replay(loaded, target, undefined);
        const result = await runCall(host, loaded.fixture);
        CHECKS[key]!(result, seen, loaded, target);
        // Every request went to the base of this host, GET only, with no Authorization.
        for (const s of seen) {
          expect(s.url.startsWith(target.baseUrl)).toBe(true);
          expect(s.init.method).toBe("GET");
          expect(authOf(s)).toBeUndefined();
        }
        expect(seen[0]?.url).toBe(`${target.baseUrl}${loaded.fixture.exchanges[0]!.path}`);
      });

      it(`${key}: the token goes only to this host and never into a message`, async () => {
        const { host, seen } = replay(loaded, target, ownToken);
        const result = await runCall(host, loaded.fixture);
        for (const s of seen) {
          expect(s.url.startsWith(target.baseUrl)).toBe(true);
          expect(authOf(s)).toBe(`Bearer ${ownToken}`);
          expect(JSON.stringify(s.init.headers)).not.toContain(otherToken);
        }
        expect(JSON.stringify(result)).not.toContain(ownToken);
        expect(JSON.stringify(result)).not.toContain(otherToken);
        if (!result.ok && result.kind === "error") {
          expect(result.message).not.toMatch(/https?:\/\//);
        }
      });
    }
  });
});

// ---------------------------------------------------------------------------------------
// createHost: the only kind-to-adapter map.
// ---------------------------------------------------------------------------------------

describe("createHost", () => {
  const env = {
    GITHUB_TOKEN: "tok-github-AAA",
    HADES_GITHUB_ENTERPRISE_TOKEN: "tok-enterprise-BBB",
    HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3",
  };

  it("returns undefined for a local remote", () => {
    expect(createHost({ kind: "local" }, readHostSettings({}), { timeoutMs: 1000 })).toBeUndefined();
  });

  it("names the adapter and gives each host only its own token", async () => {
    const settings = readHostSettings(env);
    const requests: { url: string; auth: string | undefined }[] = [];
    vi.stubGlobal("fetch", (url: unknown, init: RequestInit) => {
      requests.push({ url: String(url), auth: (init.headers as Record<string, string>)["Authorization"] });
      return Promise.resolve(jsonResponse([]));
    });

    const gh = createHost(parseRemote("git@github.com:octo/lib.git", settings.known), settings, { timeoutMs: 1000 });
    const ghe = createHost(parseRemote("https://ghe.example.test/octo/lib", settings.known), settings, {
      timeoutMs: 1000,
    });
    expect(gh).toMatchObject({ name: "GitHub", host: "github.com", project: "octo/lib" });
    expect(ghe).toMatchObject({ name: GHE_NAME, host: "ghe.example.test", project: "octo/lib" });

    await gh!.commitPulls(SHA);
    await ghe!.commitPulls(SHA);
    expect(requests).toEqual([
      { url: `https://api.github.com/repos/octo/lib/commits/${SHA}/pulls`, auth: "Bearer tok-github-AAA" },
      { url: `https://ghe.example.test/api/v3/repos/octo/lib/commits/${SHA}/pulls`, auth: "Bearer tok-enterprise-BBB" },
    ]);
  });

  it("sends no Authorization when the host's own token is not set", async () => {
    const settings = readHostSettings({
      HADES_GITHUB_ENTERPRISE_TOKEN: "tok-enterprise-BBB",
      HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3",
    });
    const auths: (string | undefined)[] = [];
    vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => {
      auths.push((init.headers as Record<string, string>)["Authorization"]);
      return Promise.resolve(jsonResponse([]));
    });
    const gh = createHost(parseRemote("https://github.com/octo/lib", settings.known), settings, { timeoutMs: 1000 });
    await gh!.commitPulls(SHA);
    expect(auths).toEqual([undefined]);
  });
});

// ---------------------------------------------------------------------------------------
// Property 5: tokens stay on their host.
// ---------------------------------------------------------------------------------------

describe("property 5: tokens stay on their host", () => {
  const GH_TOKEN = "tok-github-AAA";
  const GHE_TOKEN = "tok-enterprise-BBB";

  /** Where a generated chain sends the client at each step. */
  type Hop = "same" | "cross" | "other-port" | "http-downgrade";

  it("every request carries Authorization only when it goes to its own host's API origin", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          githubToken: fc.boolean(),
          enterpriseToken: fc.boolean(),
          enterpriseConfigured: fc.boolean(),
          useEnterprise: fc.boolean(),
          hops: fc.array(fc.constantFrom<Hop>("same", "same", "cross", "other-port", "http-downgrade"), {
            minLength: 0,
            maxLength: 6,
          }),
        }),
        async ({ githubToken, enterpriseToken, enterpriseConfigured, useEnterprise, hops }) => {
          const settings = readHostSettings({
            ...(githubToken ? { GITHUB_TOKEN: GH_TOKEN } : {}),
            ...(enterpriseToken ? { HADES_GITHUB_ENTERPRISE_TOKEN: GHE_TOKEN } : {}),
            ...(enterpriseConfigured ? { HADES_GITHUB_API_URL: "https://ghe.example.test/api/v3" } : {}),
          });
          const wantHost = useEnterprise && enterpriseConfigured ? "ghe.example.test" : "github.com";
          const target = parseRemote(`https://${wantHost}/octo/lib`, settings.known);
          if (target.kind === "local") throw new Error("target should be known");

          const apiOrigin = new URL(target.baseUrl).origin;
          const requests: { url: string; auth: string | undefined }[] = [];
          let step = 0;
          const host = createGithubHost(target, {
            ...(settings.tokenFor(target.host) !== undefined ? { token: settings.tokenFor(target.host)! } : {}),
            timeoutMs: 1000,
            name: "test",
            fetch: ((url: unknown, init: RequestInit) => {
              requests.push({ url: String(url), auth: (init.headers as Record<string, string>)["Authorization"] });
              const hop = hops[step++];
              if (hop === undefined) return Promise.resolve(jsonResponse([]));
              const location =
                hop === "same"
                  ? `${target.baseUrl}/next${step}`
                  : hop === "cross"
                    ? `https://other.example.test/x${step}`
                    : hop === "other-port"
                      ? `${apiOrigin}:9443/x${step}`
                      : `http://${new URL(apiOrigin).host}/x${step}`;
              return Promise.resolve(new Response(null, { status: 301, headers: { location } }));
            }) as typeof fetch,
          });
          await host.commitPulls(SHA);

          const own = settings.tokenFor(target.host);
          for (const r of requests) {
            // Never a request outside the API origin.
            expect(new URL(r.url).origin).toBe(apiOrigin);
            // Authorization only with this host's own token, never the other host's.
            if (own === undefined) expect(r.auth).toBeUndefined();
            else expect(r.auth).toBe(`Bearer ${own}`);
            const other = target.host === "github.com" ? GHE_TOKEN : GH_TOKEN;
            expect(r.auth ?? "").not.toContain(other);
          }
          // Chains of more than 3 same-origin hops or any foreign hop stop early.
          expect(requests.length).toBeLessThanOrEqual(4);
        },
      ),
      { numRuns: 100 },
    );
  });
});
