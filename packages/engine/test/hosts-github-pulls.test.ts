import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createGithubHost } from "../src/hosts/github.js";
import type { GitHost, HostPullDetails, HostPullFile, HostResult, RemoteTarget } from "../src/hosts/types.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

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

const authOf = (s: Seen): string | undefined => (s.init.headers as Record<string, string>)["Authorization"];

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function hostWith(
  handler: Handler,
  options: { token?: string; target?: RemoteTarget } = {},
): { host: GitHost; seen: Seen[] } {
  const seen: Seen[] = [];
  const target = options.target ?? GITHUB_TARGET;
  const host = createGithubHost(target, {
    ...(options.token !== undefined ? { token: options.token } : {}),
    timeoutMs: 10_000,
    name: target === GHE_TARGET ? GHE_NAME : "GitHub",
    fetch: ((url: unknown, init: unknown) => {
      seen.push({ url: String(url), init: (init ?? {}) as RequestInit });
      return Promise.resolve(handler(String(url), (init ?? {}) as RequestInit));
    }) as typeof fetch,
  });
  return { host, seen };
}

/** A pull request body with the real GitHub field names, plus fields the adapter must ignore. */
function pullBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    html_url: "https://github.com/octo/lib/pull/7",
    state: "open",
    draft: false,
    merged_at: null,
    title: "Add retry",
    body: "Fixes the timeout.",
    base: { ref: "main", sha: SHA_A, label: "octo:main", repo: { id: 1 } },
    head: { ref: "retry", sha: SHA_B, label: "octo:retry", user: { login: "octo" } },
    user: { login: "octo" },
    extra_unrelated_field: [1, 2, 3],
    ...overrides,
  };
}

function fileBody(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sha: "c".repeat(40),
    filename: `src/file-${n}.ts`,
    status: "modified",
    additions: 1,
    deletions: 0,
    changes: 1,
    blob_url: "https://github.com/octo/lib/blob/x/src/f.ts",
    patch: "@@ -1 +1,2 @@\n a\n+b",
    ...overrides,
  };
}

const ok = <T>(result: HostResult<T>): T => {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result)}`);
  return result.data;
};

// ---------------------------------------------------------------------------------------
// Recorded fixtures (pull*.json), replayed against both API bases
// ---------------------------------------------------------------------------------------

interface PullFixture {
  description: string;
  call: "pull" | "pullFilesPage";
  arg: number;
  page?: number;
  project: string;
  exchanges: { path: string; status: number; headers: Record<string, string>; body: unknown }[];
}

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures", "github", "recorded");
const FIXTURES: { dir: string; name: string; fixture: PullFixture }[] = readdirSync(FIXTURE_ROOT, {
  recursive: true,
  withFileTypes: true,
})
  .filter((e) => e.isFile() && e.name.startsWith("pull") && e.name.endsWith(".json"))
  .map((e) => ({
    dir: path.basename(e.parentPath),
    name: e.name.replace(/\.json$/, ""),
    fixture: JSON.parse(readFileSync(path.join(e.parentPath, e.name), "utf8")) as PullFixture,
  }));

function replay(
  fixture: PullFixture,
  target: RemoteTarget,
  token: string | undefined,
): { host: GitHost; seen: Seen[] } {
  const served = new Map(fixture.exchanges.map((x) => [`${target.baseUrl}${x.path}`, x]));
  return hostWith(
    (url) => {
      const x = served.get(url);
      if (x === undefined) return new Response("unexpected request", { status: 599 });
      return new Response(JSON.stringify(x.body), { status: x.status, headers: x.headers });
    },
    { ...(token !== undefined ? { token } : {}), target: { ...target, project: fixture.project } },
  );
}

describe("recorded pull request fixtures", () => {
  it("exist for both API bases, pull and files", () => {
    expect(FIXTURES.map((f) => `${f.dir}/${f.name}`).sort()).toEqual([
      "api.github.com/pull",
      "api.github.com/pull-files",
      "ghe.example.test/pull",
      "ghe.example.test/pull-files",
    ]);
  });

  const bases: [string, RemoteTarget, string, string][] = [
    ["api.github.com", GITHUB_TARGET, "tok-github-AAA", "tok-enterprise-BBB"],
    ["ghe.example.test", GHE_TARGET, "tok-enterprise-BBB", "tok-github-AAA"],
  ];

  describe.each(bases)("against %s", (dir, target, ownToken, otherToken) => {
    const own = FIXTURES.filter((f) => f.dir === dir);

    for (const { name, fixture } of own) {
      const run = (host: GitHost): Promise<HostResult<unknown>> =>
        fixture.call === "pull" ? host.pull(fixture.arg) : host.pullFilesPage(fixture.arg, fixture.page ?? 1);

      it(`${name}: result, request URL and method`, async () => {
        const { host, seen } = replay(fixture, target, undefined);
        const result = await run(host);
        expect(result.ok).toBe(true);
        expect(seen).toHaveLength(1);
        expect(seen[0]!.url).toBe(`${target.baseUrl}${fixture.exchanges[0]!.path}`);
        expect(seen[0]!.init.method).toBe("GET");
        expect(authOf(seen[0]!)).toBeUndefined();
        if (fixture.call === "pull") {
          const pull = ok(result) as HostPullDetails;
          // Recorded merged pull request: `state: "closed"` with `merged_at` set.
          expect(pull).toMatchObject({
            number: 3174,
            state: "merged",
            draft: false,
            base: { ref: "dev" },
            head: { ref: "fix/timezone-instance-tz-offset" },
          });
          expect(pull.base.sha).toMatch(/^[0-9a-f]{40}$/);
          expect(pull.head.sha).toMatch(/^[0-9a-f]{40}$/);
          expect(pull.title).toContain("timezone");
          expect(pull.body.length).toBeGreaterThan(0);
          const web = target === GHE_TARGET ? "https://ghe.example.test" : "https://github.com";
          expect(pull.url).toBe(`${web}/iamkun/dayjs/pull/3174`);
        } else {
          const files = ok(result) as HostPullFile[];
          expect(files.map((f) => f.path)).toEqual([
            "package.json",
            "src/plugin/timezone/index.js",
            "test/plugin/timezone.test.js",
          ]);
          expect(files.every((f) => f.status === "modified" && f.patch?.startsWith("@@"))).toBe(true);
          expect(files[2]).toMatchObject({ additions: 217, deletions: 0 });
        }
      });

      it(`${name}: the token goes only to this host and never into a result`, async () => {
        const { host, seen } = replay(fixture, target, ownToken);
        const result = await run(host);
        for (const s of seen) {
          expect(s.url.startsWith(target.baseUrl)).toBe(true);
          expect(s.init.method).toBe("GET");
          expect(authOf(s)).toBe(`Bearer ${ownToken}`);
          expect(JSON.stringify(s.init.headers)).not.toContain(otherToken);
        }
        expect(JSON.stringify(result)).not.toContain(ownToken);
        expect(JSON.stringify(result)).not.toContain(otherToken);
      });
    }
  });
});

// ---------------------------------------------------------------------------------------
// pull
// ---------------------------------------------------------------------------------------

describe("host.pull", () => {
  it("requests the pull request URL and maps the real fields", async () => {
    const { host, seen } = hostWith(() => json(pullBody()));
    const pull = ok(await host.pull(7));
    expect(seen.map((s) => s.url)).toEqual(["https://api.github.com/repos/octo/lib/pulls/7"]);
    expect(pull).toEqual({
      number: 7,
      url: "https://github.com/octo/lib/pull/7",
      state: "open",
      draft: false,
      title: "Add retry",
      body: "Fixes the timeout.",
      base: { ref: "main", sha: SHA_A },
      head: { ref: "retry", sha: SHA_B },
    });
  });

  it("uses the Enterprise API base for an Enterprise repo", async () => {
    const { host, seen } = hostWith(() => json(pullBody()), { target: GHE_TARGET });
    ok(await host.pull(7));
    expect(seen[0]!.url).toBe("https://ghe.example.test/api/v3/repos/octo/lib/pulls/7");
  });

  it("maps a null body to an empty string", async () => {
    const { host } = hostWith(() => json(pullBody({ body: null })));
    expect(ok(await host.pull(7)).body).toBe("");
  });

  it("maps merged_at to the merged state, whatever `state` says", async () => {
    const { host } = hostWith(() => json(pullBody({ state: "closed", merged_at: "2026-01-02T03:04:05Z" })));
    expect(ok(await host.pull(7)).state).toBe("merged");
    const closed = hostWith(() => json(pullBody({ state: "closed", merged_at: null }))).host;
    expect(ok(await closed.pull(7)).state).toBe("closed");
  });

  it("keeps draft: true, and defaults a missing draft to false", async () => {
    const draft = hostWith(() => json(pullBody({ draft: true }))).host;
    expect(ok(await draft.pull(7)).draft).toBe(true);
    const { draft: _omitted, ...withoutDraft } = pullBody();
    void _omitted;
    const old = hostWith(() => json(withoutDraft)).host;
    expect(ok(await old.pull(7)).draft).toBe(false);
  });

  it("returns not-found for 404 and 422, and rate-limited with a reset time", async () => {
    expect(await hostWith(() => json({ message: "Not Found" }, 404)).host.pull(7)).toEqual({
      ok: false,
      kind: "not-found",
    });
    expect(await hostWith(() => json({}, 422)).host.pull(7)).toEqual({ ok: false, kind: "not-found" });
    const limited = await hostWith(() =>
      json({ message: "API rate limit exceeded" }, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "2000000000",
      }),
    ).host.pull(7);
    expect(limited).toEqual({ ok: false, kind: "rate-limited", resetAt: new Date(2_000_000_000_000).toISOString() });
  });

  it("rejects a response with a bad SHA, an unknown state or a missing field", async () => {
    for (const bad of [
      pullBody({ base: { ref: "main", sha: "abc" } }),
      pullBody({ head: { ref: "x", sha: "G".repeat(40) } }),
      pullBody({ state: "weird" }),
      pullBody({ title: undefined }),
      { not: "a pull" },
    ]) {
      const result = await hostWith(() => json(bad)).host.pull(7);
      expect(result).toMatchObject({ ok: false, kind: "error" });
      expect((result as { message: string }).message).toMatch(/unexpected shape/);
    }
  });

  it("refuses an invalid number without sending a request", async () => {
    const { host, seen } = hostWith(() => json(pullBody()));
    for (const n of [0, -1, 1.5, Number.NaN]) expect(await host.pull(n)).toMatchObject({ ok: false, kind: "error" });
    expect(seen).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// pullFilesPage
// ---------------------------------------------------------------------------------------

describe("host.pullFilesPage", () => {
  it("requests per_page=100 and the page, GET only", async () => {
    const { host, seen } = hostWith(() => json([fileBody(1)]));
    ok(await host.pullFilesPage(7, 1));
    ok(await host.pullFilesPage(7, 12));
    expect(seen.map((s) => s.url)).toEqual([
      "https://api.github.com/repos/octo/lib/pulls/7/files?per_page=100&page=1",
      "https://api.github.com/repos/octo/lib/pulls/7/files?per_page=100&page=12",
    ]);
    expect(seen.every((s) => s.init.method === "GET")).toBe(true);
  });

  it("maps every file status and previous_filename", async () => {
    const statuses = ["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"] as const;
    const body = statuses.map((status, i) =>
      fileBody(i, {
        status,
        ...(status === "renamed" || status === "copied" ? { previous_filename: `old/file-${i}.ts` } : {}),
      }),
    );
    const files = ok(await hostWith(() => json(body)).host.pullFilesPage(7, 1));
    expect(files.map((f) => f.status)).toEqual([...statuses]);
    expect(files[3]).toMatchObject({ path: "src/file-3.ts", previousPath: "old/file-3.ts" });
    expect(files[4]).toMatchObject({ previousPath: "old/file-4.ts" });
    expect(files[0]!.previousPath).toBeUndefined();
    expect(files[0]).toEqual({
      path: "src/file-0.ts",
      status: "added",
      additions: 1,
      deletions: 0,
      patch: "@@ -1 +1,2 @@\n a\n+b",
    });
  });

  it("keeps a file with no patch (binary or very large) and does not invent one", async () => {
    const { patch: _p, ...noPatch } = fileBody(1, { filename: "logo.png", additions: 0, deletions: 0 });
    void _p;
    const files = ok(await hostWith(() => json([noPatch])).host.pullFilesPage(7, 1));
    expect(files).toEqual([{ path: "logo.png", status: "modified", additions: 0, deletions: 0 }]);
    expect("patch" in files[0]!).toBe(false);
  });

  it("returns a full 100-entry page, then a short page", async () => {
    const pages: Record<string, unknown[]> = {
      "1": Array.from({ length: 100 }, (_, i) => fileBody(i)),
      "2": Array.from({ length: 3 }, (_, i) => fileBody(100 + i)),
    };
    const { host, seen } = hostWith((url) => json(pages[new URL(url).searchParams.get("page")!] ?? []));
    const first = ok(await host.pullFilesPage(7, 1));
    const second = ok(await host.pullFilesPage(7, 2));
    expect(first).toHaveLength(100);
    expect(second).toHaveLength(3);
    expect(second[0]!.path).toBe("src/file-100.ts");
    expect(seen).toHaveLength(2);
  });

  it("returns a rate limit on page 2 and leaves page 1 usable", async () => {
    const { host } = hostWith((url) =>
      new URL(url).searchParams.get("page") === "1"
        ? json(Array.from({ length: 100 }, (_, i) => fileBody(i)))
        : json({ message: "API rate limit exceeded" }, 403, {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "2000000000",
          }),
    );
    const page1 = ok(await host.pullFilesPage(7, 1));
    expect(page1).toHaveLength(100);
    expect(await host.pullFilesPage(7, 2)).toEqual({
      ok: false,
      kind: "rate-limited",
      resetAt: new Date(2_000_000_000_000).toISOString(),
    });
    expect(page1).toHaveLength(100); // the earlier page is not affected
  });

  it("drops the patch of Secret files and of files renamed from one, and only those", async () => {
    const body = [
      fileBody(1, { filename: ".env.production", status: "added", patch: "@@ -0,0 +1 @@\n+API_KEY=hunter2" }),
      fileBody(2, { filename: "certs/server.pem", patch: "@@ -1 +1 @@\n-a\n+b" }),
      fileBody(3, {
        filename: "config/settings.ts",
        status: "renamed",
        previous_filename: ".env",
        patch: "@@ -1 +1 @@\n-SECRET=1\n+SECRET=2",
      }),
      fileBody(4, { filename: "src/app.ts", patch: "@@ -1 +1 @@\n-a\n+b" }),
    ];
    const files = ok(await hostWith(() => json(body)).host.pullFilesPage(7, 1));
    expect(files.map((f) => f.patch !== undefined)).toEqual([false, false, false, true]);
    expect(files.map((f) => f.path)).toEqual([".env.production", "certs/server.pem", "config/settings.ts", "src/app.ts"]);
    expect(files[0]).toMatchObject({ status: "added", additions: 1 }); // metadata stays
    expect(JSON.stringify(files)).not.toContain("hunter2");
    expect(JSON.stringify(files)).not.toContain("SECRET=");
  });

  it("returns not-found, rejects a bad shape, and refuses a bad number or page without a request", async () => {
    expect(await hostWith(() => json({}, 404)).host.pullFilesPage(7, 1)).toEqual({ ok: false, kind: "not-found" });
    const shape = await hostWith(() => json([fileBody(1, { status: "weird" })])).host.pullFilesPage(7, 1);
    expect(shape).toMatchObject({ ok: false, kind: "error" });
    const notArray = await hostWith(() => json({ message: "x" })).host.pullFilesPage(7, 1);
    expect(notArray).toMatchObject({ ok: false, kind: "error" });
    const { host, seen } = hostWith(() => json([]));
    for (const [n, p] of [[0, 1], [7, 0], [7, -1], [7, 1.5], [1.5, 1]] as const) {
      expect(await host.pullFilesPage(n, p)).toMatchObject({ ok: false, kind: "error" });
    }
    expect(seen).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Tokens and abort, for both methods
// ---------------------------------------------------------------------------------------

describe("tokens, redirects and abort", () => {
  it("sends each request with the token of its own host only", async () => {
    for (const [target, own, other] of [
      [GITHUB_TARGET, "tok-github-AAA", "tok-enterprise-BBB"],
      [GHE_TARGET, "tok-enterprise-BBB", "tok-github-AAA"],
    ] as const) {
      const { host, seen } = hostWith((url) => (url.includes("/files") ? json([fileBody(1)]) : json(pullBody())), {
        token: own,
        target,
      });
      ok(await host.pull(7));
      ok(await host.pullFilesPage(7, 1));
      ok(await host.pullFilesPage(7, 2));
      expect(seen).toHaveLength(3);
      for (const s of seen) {
        expect(s.url.startsWith(target.baseUrl)).toBe(true);
        expect(s.init.method).toBe("GET");
        expect(authOf(s)).toBe(`Bearer ${own}`);
        expect(JSON.stringify(s.init.headers)).not.toContain(other);
      }
    }
  });

  it("follows a redirect inside the API origin and refuses one to another origin", async () => {
    const same = hostWith((url) =>
      url.includes("/repos/octo/")
        ? new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/9/pulls/7" } })
        : json(pullBody()),
    );
    ok(await same.host.pull(7));
    expect(same.seen.map((s) => s.url)).toEqual([
      "https://api.github.com/repos/octo/lib/pulls/7",
      "https://api.github.com/repositories/9/pulls/7",
    ]);
    const cross = hostWith(
      () => new Response(null, { status: 302, headers: { location: "https://evil.example.test/steal" } }),
      { token: "tok-github-AAA" },
    );
    const result = await cross.host.pull(7);
    expect(result).toMatchObject({ ok: false, kind: "error" });
    expect(JSON.stringify(result)).not.toContain("evil.example.test");
    expect(cross.seen).toHaveLength(1); // the token was never sent to the other origin
  });

  const abortable: Handler = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init.signal as AbortSignal;
      if (signal.aborted) reject(new DOMException("aborted", "AbortError"));
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });

  it("ends a request early when the caller's signal aborts, with a 'request cancelled' error", async () => {
    const controller = new AbortController();
    const { host } = hostWith(abortable);
    const pending = host.pull(7, { signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ ok: false, kind: "error", message: "GitHub request cancelled" });

    const files = new AbortController();
    const pendingFiles = host.pullFilesPage(7, 1, { signal: files.signal });
    files.abort();
    expect(await pendingFiles).toMatchObject({ ok: false, kind: "error", message: "GitHub request cancelled" });
  });

  it("makes no network call that outlives an already aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const { host } = hostWith(abortable);
    expect(await host.pull(7, { signal: controller.signal })).toMatchObject({ ok: false, message: "GitHub request cancelled" });
  });

  it("still applies the timeout when a signal is given", async () => {
    const seen: AbortSignal[] = [];
    const host = createGithubHost(GITHUB_TARGET, {
      timeoutMs: 20,
      name: "GitHub",
      fetch: ((_u: unknown, init: RequestInit) => {
        seen.push(init.signal as AbortSignal);
        return new Promise<Response>((_res, rej) => {
          (init.signal as AbortSignal).addEventListener("abort", () => rej(new DOMException("timeout", "TimeoutError")));
        });
      }) as typeof fetch,
    });
    const result = await host.pull(7, { signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: false, kind: "error" });
    expect((result as { message: string }).message).not.toMatch(/cancelled/);
    expect(seen).toHaveLength(1);
  });
});
