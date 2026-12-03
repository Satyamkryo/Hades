import { z } from "zod";
import { HadesAbortError, makeSecretRedactor } from "@hades/engine";
import type { RemoteTarget } from "@hades/engine";

/** Every Cerberus request has a 10-second timeout (Requirement 19.2). */
export const CERBERUS_TIMEOUT_MS = 10_000;

/** A redirect may be followed this many times per GET; a POST follows none. */
const MAX_REDIRECTS = 3;

export interface CerberusClientOptions {
  target: RemoteTarget;
  /** "GitHub" or "GitHub Enterprise (<host>)", used in every message. */
  name: string;
  /** `owner/repo` on GitHub. */
  project: string;
  /** The Write token for this host only; sent only as an `Authorization` header. */
  token: string;
  /** The variable the token came from, for messages. Never the value. */
  tokenVariable: string;
  /** For tests. Default: `globalThis.fetch`, looked up at call time. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export type CerberusFailure =
  | { kind: "cancelled" }
  | { kind: "rate-limited"; status: number; message: string }
  | { kind: "error"; status?: number; message: string };

export type CerberusResult<T> = { ok: true; data: T } | { ok: false; failure: CerberusFailure };

export interface CerberusRequestOptions {
  signal?: AbortSignal;
}

function isRateLimit(status: number, headers: Headers, body: string): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  return (
    headers.get("x-ratelimit-remaining") === "0" ||
    headers.get("retry-after") !== null ||
    /rate limit/i.test(body)
  );
}

function retryNote(headers: Headers): string {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number.parseInt(retryAfter, 10);
    if (Number.isFinite(seconds)) return `in ${seconds} seconds`;
  }
  const reset = headers.get("x-ratelimit-reset");
  if (reset !== null) {
    const at = new Date(Number.parseInt(reset, 10) * 1000);
    if (!Number.isNaN(at.getTime())) return `after ${at.toISOString()}`;
  }
  return "soon";
}

export function createCerberusClient(options: CerberusClientOptions): {
  readonly name: string;
  readonly project: string;
  get<T>(path: string, schema: z.ZodType<T>, opts?: CerberusRequestOptions): Promise<CerberusResult<T>>;
  post<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    opts?: CerberusRequestOptions,
  ): Promise<CerberusResult<T>>;
} {
  const { target, name, token, tokenVariable } = options;
  const timeoutMs = options.timeoutMs ?? CERBERUS_TIMEOUT_MS;
  const apiOrigin = new URL(target.baseUrl).origin;
  const doFetch = (...args: Parameters<typeof fetch>): Promise<Response> =>
    (options.fetch ?? globalThis.fetch)(...args);
  const redact = makeSecretRedactor({ ...process.env, [tokenVariable]: token });

  const error = (status: number | undefined, message: string): CerberusFailure => ({
    kind: "error",
    ...(status !== undefined ? { status } : {}),
    message: redact.text(message),
  });

  /** The error message of Requirement 19.1: the adapter name, the status, never a token or raw URL. */
  function statusError(status: number, headers: Headers, body: string): CerberusFailure {
    const quoted = body.trim().slice(0, 500);
    switch (status) {
      case 401:
        return {
          kind: "error",
          status,
          message: redact.text(
            `${name} request failed with status 401: the Write token is missing, wrong or expired; set ${tokenVariable} and try again.`,
          ),
        };
      case 403:
        return {
          kind: "error",
          status,
          message: redact.text(
            `${name} request failed with status 403: the token lacks "Pull requests: Read and write" on this repo.`,
          ),
        };
      case 404:
        return {
          kind: "error",
          status,
          message: redact.text(
            `${name} request failed with status 404: the pull request does not exist, or the token cannot see the repo.`,
          ),
        };
      case 422: {
        let detail = "GitHub rejected the review.";
        try {
          const parsed = JSON.parse(body) as { errors?: { message?: unknown }[] };
          const messages = (parsed.errors ?? [])
            .map((e) => (typeof e.message === "string" ? e.message : ""))
            .filter((m) => m !== "");
          if (messages.length > 0) detail = messages.join("; ").slice(0, 500);
        } catch {
          if (quoted !== "") detail = quoted;
        }
        return {
          kind: "error",
          status,
          message: redact.text(
            `${name} request failed with status 422: ${detail} Cerberus places only lines it found in GitHub's diff, so a 422 means the diff changed: preview again.`,
          ),
        };
      }
      default:
        return error(
          status,
          `${name} request failed with status ${status}${quoted === "" ? "" : `: ${quoted}`}`,
        );
    }
  }

  async function send(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    callerSignal?: AbortSignal,
  ): Promise<Response | CerberusFailure> {
    let url = `${target.baseUrl}${path}`;
    let hops = 0;
    for (;;) {
      let response: Response;
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await doFetch(url, {
          method,
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            Authorization: `Bearer ${token}`,
            ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
          },
          ...(method === "POST" && body !== undefined ? { body: JSON.stringify(body) } : {}),
          redirect: "manual",
          signal: callerSignal === undefined ? timeout : AbortSignal.any([timeout, callerSignal]),
        });
      } catch (caught) {
        if (callerSignal?.aborted === true) return { kind: "cancelled" };
        if (caught instanceof HadesAbortError || (caught instanceof Error && caught.name === "AbortError")) {
          return { kind: "cancelled" };
        }
        const message = caught instanceof Error ? caught.message : String(caught);
        return error(undefined, `${name} request failed: ${message}`);
      }
      if (response.status < 300 || response.status >= 400) return response;
      // A redirect of a POST is never followed: it is an error naming the status.
      if (method === "POST") {
        const status = response.status;
        await response.body?.cancel().catch(() => undefined);
        return error(status, `${name} request failed with status ${status}: a POST redirect is not followed.`);
      }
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
        return error(status, `${name} request failed with status ${status} (redirect without a location)`);
      }
      if (next.origin !== apiOrigin) {
        return error(status, `${name} request failed with status ${status} (redirect to another host)`);
      }
      hops += 1;
      if (hops > MAX_REDIRECTS) {
        return error(status, `${name} request failed with status ${status} (redirected too many times)`);
      }
      url = next.href;
    }
  }

  async function call<T>(
    method: "GET" | "POST",
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    opts?: CerberusRequestOptions,
  ): Promise<CerberusResult<T>> {
    const received = await send(method, path, body, opts?.signal);
    if (!(received instanceof Response)) return { ok: false, failure: received };
    const response = received;
    let text = "";
    try {
      text = await response.text();
    } catch (caught) {
      if (opts?.signal?.aborted === true) return { ok: false, failure: { kind: "cancelled" } };
      const message = caught instanceof Error ? caught.message : String(caught);
      return { ok: false, failure: error(undefined, `${name} request failed: ${message}`) };
    }
    if (isRateLimit(response.status, response.headers, text)) {
      const status = response.status;
      return {
        ok: false,
        failure: {
          kind: "rate-limited",
          status,
          message: redact.text(`${name} rate limit reached (status ${status}); try again ${retryNote(response.headers)}.`),
        },
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, failure: statusError(response.status, response.headers, text) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { ok: false, failure: error(response.status, `${name} response was not JSON`) };
    }
    const checked = schema.safeParse(parsed);
    if (!checked.success) {
      return { ok: false, failure: error(response.status, `${name} response had an unexpected shape`) };
    }
    return { ok: true, data: checked.data };
  }

  return {
    name,
    project: options.project,
    get: <T>(path: string, schema: z.ZodType<T>, opts?: CerberusRequestOptions) =>
      call("GET", path, schema, undefined, opts),
    post: <T>(path: string, body: unknown, schema: z.ZodType<T>, opts?: CerberusRequestOptions) =>
      call("POST", path, schema, body, opts),
  };
}
