import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Tests-only fake GitHub host. It serves recorded responses from
 * `test/fixtures/github/` and never sends a request anywhere: every response
 * is built in memory from a fixture file.
 *
 * The host is `api.fake.invalid`, which can never resolve, and the fetch
 * guard installed by `test/setup.ts` fails any request whose host has no
 * fake registered, so no Cerberus test can reach a real git host
 * (Requirement 23.2.6).
 */
export const FAKE_API_HOST = "api.fake.invalid";
export const FAKE_API_BASE = `https://${FAKE_API_HOST}`;
export const FAKE_WEB_BASE = "https://fake.invalid";
export const FAKE_PROJECT = "octo/lib";
export const FAKE_PULL_NUMBER = 7;

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "github");

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), "utf8"));
}

export interface SeenRequest {
  method: string;
  url: string;
  authorization: string | null;
  body: string | null;
}

export type FakePullScenario = "open" | "closed" | "merged" | "draft";

export interface FakeGithub {
  fetch: typeof fetch;
  requests: SeenRequest[];
  close(): void;
}

type Handler = (req: Request) => Promise<Response>;

const registry = new Map<string, Handler>();

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function pageParam(url: URL): number {
  const page = Number(url.searchParams.get("page") ?? "1");
  return Number.isInteger(page) && page >= 1 ? page : 1;
}

function authError(authorization: string | null): Response | null {
  if (authorization === null) return null;
  if (authorization.includes("bad-token")) return json(fixture("error-401.json"), 401);
  if (authorization.includes("forbidden-token")) return json(fixture("error-403.json"), 403);
  if (authorization.includes("rate-limited-token")) {
    return json(fixture("rate-limit.json"), 403, {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "1893456000",
      "retry-after": "60",
    });
  }
  return null;
}

function handlerFor(scenario: FakePullScenario): Handler {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const authorization = req.headers.get("authorization");
    const denied = authError(authorization);
    if (denied !== null) return denied;
    const pullPath = `/repos/${FAKE_PROJECT}/pulls/${FAKE_PULL_NUMBER}`;
    if (url.pathname === "/user" && req.method === "GET") return json(fixture("user.json"));
    if (url.pathname === `${pullPath}` && req.method === "GET") {
      return json(fixture(`pull-${scenario}.json`));
    }
    if (url.pathname === `${pullPath}/files` && req.method === "GET") {
      const page = pageParam(url);
      if (page === 1) return json(fixture("files-page1.json"));
      if (page === 2) return json(fixture("files-page2.json"));
      return json([]);
    }
    if (url.pathname === `${pullPath}/comments` && req.method === "GET") {
      const page = pageParam(url);
      if (page === 1) return json(fixture("comments-page1.json"));
      if (page === 2) return json(fixture("comments-page2.json"));
      return json([]);
    }
    if (url.pathname === `${pullPath}/reviews` && req.method === "GET") {
      return pageParam(url) === 1 ? json(fixture("reviews-page1.json")) : json([]);
    }
    if (url.pathname === `${pullPath}/reviews` && req.method === "POST") {
      const body = await req.text();
      if (body.includes("trigger-422")) return json(fixture("error-422.json"), 422);
      return json(fixture("created-review.json"));
    }
    return json(fixture("error-404.json"), 404);
  };
}

/**
 * Register the fake host and return its `fetch` (inject it into the code
 * under test), the requests it saw, and `close` to unregister it.
 */
export function createFakeGithubFetch(opts: { pull?: FakePullScenario } = {}): FakeGithub {
  const requests: SeenRequest[] = [];
  const handle = handlerFor(opts.pull ?? "open");
  registry.set(FAKE_API_HOST, async (req: Request): Promise<Response> => {
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.get("authorization"),
      body: req.method === "GET" || req.method === "HEAD" ? null : await req.clone().text(),
    });
    return handle(req);
  });
  const fetch = ((input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) =>
    registry.get(FAKE_API_HOST)?.(new Request(input, init)) ??
    Promise.reject(new Error("test fetch guard: the fake GitHub host was closed"))) as typeof fetch;
  return {
    fetch,
    requests,
    close: () => {
      registry.delete(FAKE_API_HOST);
    },
  };
}

/**
 * Fail any global `fetch` whose host has no fake registered. Installed once
 * by `test/setup.ts`; with no fake every host throws.
 */
export function installFetchGuard(): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let host: string;
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      throw new Error("test fetch guard: not a URL; tests must not send requests to real git hosts");
    }
    const handle = registry.get(host);
    if (handle === undefined) {
      throw new Error(`test fetch guard: no fake host for ${host}; tests must not send requests to real git hosts`);
    }
    return handle(new Request(input, init));
  }) as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}
