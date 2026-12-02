import { z } from "zod";
import { makeSecretFileMatcher } from "../classify/files.js";
import { redact } from "../report/redact.js";
import type {
  GitHost,
  HostIssue,
  HostPull,
  HostPullDetails,
  HostPullFile,
  HostResult,
  HostReviewComment,
  RemoteTarget,
} from "./types.js";

// The pulls response has no `merged` boolean; merge state comes from
// `merged_at` (`string | null`, always present), derived as `merged_at !== null`.
const pullSchema = z
  .object({
    number: z.number(),
    html_url: z.string(),
    body: z.string().nullable(),
    merged_at: z.string().nullable(),
  })
  .transform((p): HostPull => ({
    kind: "pr",
    number: p.number,
    url: p.html_url,
    merged: p.merged_at !== null,
    body: p.body ?? "",
  }));
const pullsSchema = z.array(pullSchema);

const reviewCommentSchema = z
  .object({
    id: z.number(),
    html_url: z.string(),
    path: z.string(),
    body: z.string().nullable(),
    created_at: z.string(),
  })
  .transform((c): HostReviewComment => ({
    id: c.id,
    url: c.html_url,
    path: c.path,
    body: c.body ?? "",
    createdAt: c.created_at,
  }));
const reviewCommentsSchema = z.array(reviewCommentSchema);

const issueSchema = z
  .object({
    number: z.number(),
    html_url: z.string(),
    body: z.string().nullable(),
  })
  .transform((i): HostIssue => ({ number: i.number, url: i.html_url, body: i.body ?? "" }));

const HEX40 = /^[0-9a-f]{40}$/;

// Real GitHub fields; unknown fields are ignored. `draft` is missing on older Enterprise Server
// versions. Merge state comes from `merged_at`, as for `pullSchema`.
const pullDetailsSchema = z
  .object({
    number: z.number().int().positive(),
    html_url: z.string(),
    state: z.enum(["open", "closed"]),
    draft: z.boolean().optional(),
    merged_at: z.string().nullable(),
    title: z.string(),
    body: z.string().nullable(),
    base: z.object({ ref: z.string(), sha: z.string().regex(HEX40) }),
    head: z.object({ ref: z.string(), sha: z.string().regex(HEX40) }),
  })
  .transform(
    (p): HostPullDetails => ({
      number: p.number,
      url: p.html_url,
      state: p.merged_at !== null ? "merged" : p.state,
      draft: p.draft ?? false,
      title: p.title,
      body: p.body ?? "",
      base: { ref: p.base.ref, sha: p.base.sha },
      head: { ref: p.head.ref, sha: p.head.sha },
    }),
  );

const pullFileSchema = z
  .object({
    filename: z.string(),
    status: z.enum(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]),
    previous_filename: z.string().optional(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    patch: z.string().optional(),
  })
  .transform((f): HostPullFile => {
    const file: HostPullFile = {
      path: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
    };
    if (f.previous_filename !== undefined) file.previousPath = f.previous_filename;
    if (f.patch !== undefined) file.patch = f.patch;
    return file;
  });
const pullFilesSchema = z.array(pullFileSchema);

export interface GithubHostOptions {
  /** The target host's token only. Without it, requests are unauthenticated. */
  token?: string;
  timeoutMs: number;
  /** "GitHub" or "GitHub Enterprise (<host>)", used in every message. */
  name: string;
  /** For tests. Default: `globalThis.fetch`, looked up at call time. */
  fetch?: typeof fetch;
}

/** A redirect to the same origin may be followed this many times per request. */
const MAX_REDIRECTS = 3;

/**
 * Read-only GitHub client for one repo, over plain `fetch` (GET only, no Octokit, so the
 * engine stays UI- and library-free). It talks only to the API base of `target`. The token
 * lives in this closure and is only ever sent as an `Authorization` header; redirects are
 * followed by hand and only within the API origin, so the token never leaves its host.
 * Every message is redacted and names the status, never a URL.
 */
export function createGithubHost(target: RemoteTarget, options: GithubHostOptions): GitHost {
  const { token, timeoutMs, name } = options;
  const [owner = "", repo = ""] = target.project.split("/");
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const apiOrigin = new URL(target.baseUrl).origin;
  const isSecretFile = makeSecretFileMatcher();

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "hades-engine",
  };
  if (token !== undefined && token.trim() !== "") {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const safe = (message: string): string => redact(message, token);
  const failure = (message: string): HostResult<never> => ({
    ok: false,
    kind: "error",
    message: safe(message),
  });

  /** ISO text for a millisecond time, or undefined outside the JavaScript Date range. */
  const isoOrUndefined = (ms: number | undefined): string | undefined => {
    if (ms === undefined || !Number.isFinite(ms)) return undefined;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  };
  /**
   * When to retry: `Retry-After` when valid; `x-ratelimit-reset` only when the primary quota
   * is spent (`x-ratelimit-remaining: 0`). Otherwise undefined, so the caller applies its own
   * short fallback for secondary limits.
   */
  const rateLimitReset = (response: Response): string | undefined => {
    let resetAt: number | undefined;
    const reset = response.headers.get("x-ratelimit-reset");
    if (reset !== null) {
      const seconds = Number.parseInt(reset, 10);
      if (Number.isFinite(seconds)) resetAt = seconds * 1000;
    }
    if (isoOrUndefined(resetAt) === undefined) resetAt = undefined;
    const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter !== null) {
      const seconds = Number.parseInt(retryAfter, 10);
      if (Number.isFinite(seconds)) {
        const retryAt = Date.now() + seconds * 1000;
        if (isoOrUndefined(retryAt) !== undefined) {
          const deadline = exhausted && resetAt !== undefined ? Math.max(retryAt, resetAt) : retryAt;
          return isoOrUndefined(deadline);
        }
      }
    }
    return exhausted ? isoOrUndefined(resetAt) : undefined;
  };  /** One GET with a manual redirect loop. Returns the final response or a failure. */
  async function request(
    path: string,
    callerSignal?: AbortSignal,
  ): Promise<Response | HostResult<never>> {
    let url = `${target.baseUrl}${path}`;
    let hops = 0;
    for (;;) {
      let response: Response;
      try {
        // One timeout per request; the caller's signal (a cancelled Judgment) ends it early.
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await (options.fetch ?? globalThis.fetch)(url, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: callerSignal === undefined ? timeout : AbortSignal.any([timeout, callerSignal]),
        });
      } catch (error) {
        if (callerSignal?.aborted === true) return failure(`${name} request cancelled`);
        const message = error instanceof Error ? error.message : String(error);
        return failure(`${name} request failed: ${message}`);
      }
      if (response.status < 300 || response.status >= 400) return response;

      const status = response.status;
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      let next: URL | undefined;
      if (location !== null) {
        try {
          next = new URL(location, url);
        } catch {
          next = undefined;
        }
      }
      if (next === undefined) {
        return failure(`${name} request failed with status ${status} (redirect without a location)`);
      }
      if (next.origin !== apiOrigin) {
        return failure(`${name} request redirected to another host (status ${status})`);
      }
      hops += 1;
      if (hops > MAX_REDIRECTS) {
        return failure(`${name} request redirected too many times (status ${status})`);
      }
      url = next.href;
    }
  }

  async function get<T>(
    path: string,
    schema: z.ZodType<T>,
    callerSignal?: AbortSignal,
  ): Promise<HostResult<T>> {
    const received = await request(path, callerSignal);
    if (!(received instanceof Response)) return received;
    const response = received;

    let body = "";
    try {
      body = await response.text();
    } catch (error) {
      if (callerSignal?.aborted === true) return failure(`${name} request cancelled`);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`${name} request failed: ${message}`);
    }

    // The commit is not on the host (or the repo moved): a miss, not an error.
    if (response.status === 404 || response.status === 422) {
      return { ok: false, kind: "not-found" };
    }
    if (response.status === 403 || response.status === 429) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      // 429 is a rate limit by status alone; 403 needs a header or text, so a permission
      // error does not trigger backoff.
      if (
        response.status === 429 ||
        remaining === "0" ||
        response.headers.get("retry-after") !== null ||
        /rate limit/i.test(body)
      ) {
        const resetAt = rateLimitReset(response);
        return resetAt === undefined
          ? { ok: false, kind: "rate-limited" }
          : { ok: false, kind: "rate-limited", resetAt };
      }
    }
    if (response.status < 200 || response.status >= 300) {
      return failure(`${name} request failed with status ${response.status}: ${body}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(body) as unknown;
    } catch {
      return { ok: false, kind: "error", message: `${name} response was not JSON` };
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      return { ok: false, kind: "error", message: `${name} response had an unexpected shape` };
    }
    return { ok: true, data: parsed.data };
  }

  return {
    kind: "github",
    name,
    host: target.host,
    project: target.project,
    authenticated: headers["Authorization"] !== undefined,
    commitPulls: (sha) => get(`${repoPath}/commits/${encodeURIComponent(sha)}/pulls`, pullsSchema),
    async reviewComments(pull) {
      const result = await get(
        `${repoPath}/pulls/${encodeURIComponent(pull)}/comments?per_page=100`,
        reviewCommentsSchema,
      );
      if (!result.ok) return result;
      // Comments on Secret files and empty comments never reach the cache or an echo Source.
      return {
        ok: true,
        data: result.data.filter((c) => !isSecretFile(c.path) && c.body.trim() !== ""),
      };
    },
    issue: (number) => get(`${repoPath}/issues/${encodeURIComponent(number)}`, issueSchema),
    pull(number, opts) {
      if (!Number.isInteger(number) || number < 1) return Promise.resolve(failure(`${name} pull request number is invalid`));
      return get(`${repoPath}/pulls/${number}`, pullDetailsSchema, opts?.signal);
    },
    async pullFilesPage(number, page, opts) {
      if (!Number.isInteger(number) || number < 1 || !Number.isInteger(page) || page < 1) {
        return failure(`${name} pull request number or page is invalid`);
      }
      const result = await get(
        `${repoPath}/pulls/${number}/files?per_page=100&page=${page}`,
        pullFilesSchema,
        opts?.signal,
      );
      if (!result.ok) return result;
      // A Secret file's patch never leaves the adapter (not in a result, a cache or a brief).
      return {
        ok: true,
        data: result.data.map((f) => {
          if (f.patch === undefined) return f;
          if (!isSecretFile(f.path) && (f.previousPath === undefined || !isSecretFile(f.previousPath))) {
            return f;
          }
          const { patch: _dropped, ...rest } = f;
          void _dropped;
          return rest;
        }),
      };
    },
    commitUrl: (sha) => `${target.webUrl}/${owner}/${repo}/commit/${sha}`,
    pullUrl: (number) => `${target.webUrl}/${owner}/${repo}/pull/${number}`,
  };
}
