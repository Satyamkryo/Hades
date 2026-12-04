import { timingSafeEqual } from "node:crypto";

/**
 * The guard for every Dashboard server request, in order:
 * 1. the Host header must be exactly `127.0.0.1:<port>`, else `403`;
 * 2. the method must be GET or HEAD, else `405`;
 * 3. `GET /?t=<token>` with the right token sets the per-port cookie and
 *    redirects to the Live Screen;
 * 4. any other request must carry that cookie with the token value
 *    (constant-time compare), else `403`.
 *
 * The cookie is named per port because cookies are shared across ports, so
 * two Sessions in the same profile never overwrite each other's token.
 */

export function cookieName(port: number): string {
  return `hades_${port}`;
}

export type GuardResult =
  | { ok: true; redirect?: string }
  | { ok: false; status: 403 | 405 };

export function checkRequest(opts: {
  token: string;
  port: number;
  host: string | undefined;
  method: string | undefined;
  path: string;
  queryToken: string | null;
  cookieHeader: string | undefined;
}): GuardResult {
  if (opts.host !== `127.0.0.1:${opts.port}`) return { ok: false, status: 403 };
  if (opts.method !== "GET" && opts.method !== "HEAD") return { ok: false, status: 405 };
  if (opts.path === "/" || opts.path === "") {
    if (opts.queryToken !== null && safeEqual(opts.queryToken, opts.token)) {
      return { ok: true, redirect: "/live.html" };
    }
    return { ok: false, status: 403 };
  }
  const cookie = readCookie(opts.cookieHeader, cookieName(opts.port));
  if (cookie === undefined || !safeEqual(cookie, opts.token)) return { ok: false, status: 403 };
  return { ok: true };
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined || header === "") return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}
