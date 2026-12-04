import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeSecretRedactor } from "@hades/engine";
import type { ActivityLog } from "../activity/log.js";
import { readArchive } from "../data/archive.js";
import { readCerberus } from "../data/cerberus.js";
import { readJudgment } from "../data/judgment.js";
import { buildLive, buildSession } from "../data/live.js";
import { readHome, resolveRepoRoot } from "../data/repos.js";
import { readUnderworld } from "../data/underworld.js";
import { log } from "../../log.js";
import { redactDeep } from "../../redact.js";
import { checkRequest, cookieName } from "./guard.js";
import { SseHub } from "./sse.js";
import { resolveStaticFile } from "./static.js";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
};

const UI_PAGES = new Set([
  "live.html",
  "judgment.html",
  "underworld.html",
  "archive.html",
  "cerberus.html",
  "phantom.html",
  "home.html",
]);

// Window/taskbar icons and the app manifest, served from the page root.
const ROOT_FILES = new Set([
  "icon-16.png",
  "icon-32.png",
  "icon-48.png",
  "icon-192.png",
  "icon-256.png",
  "icon-512.png",
  "favicon.ico",
  "manifest.webmanifest",
]);

export type DashboardMode = "auto" | "manual" | "off";

export interface DashboardStartOptions {
  activity: ActivityLog;
  hadesHome: string;
  env?: NodeJS.ProcessEnv;
  mode: DashboardMode;
}

function packageDist(): string {
  // The built layout is dist/dashboard/{ui,assets} with this file at
  // dist/dashboard/server/http.js; in vitest the same relative layout holds
  // under src/dashboard/.
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * The Dashboard server: an HTTP listener on `127.0.0.1` with a random port
 * and a random Session token. Serves the pages, their files, two JSON
 * endpoints and the live stream; everything else is `404`. Never loads
 * remote content, uses no web framework and has no build step.
 */
export class DashboardServer {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly mode: DashboardMode;
  private readonly server: Server;
  private readonly hub: SseHub;
  private readonly activity: ActivityLog;
  private readonly hadesHome: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly uiRoot: string;
  private readonly assetsRoot: string;
  private closed = false;

  constructor(
    server: Server,
    opts: { activity: ActivityLog; hadesHome: string; env: NodeJS.ProcessEnv; mode: DashboardMode; port: number; token: string },
  ) {
    this.server = server;
    this.activity = opts.activity;
    this.hadesHome = opts.hadesHome;
    this.env = opts.env;
    this.mode = opts.mode;
    this.port = opts.port;
    this.token = opts.token;
    this.url = `http://127.0.0.1:${opts.port}/?t=${opts.token}`;
    const dist = packageDist();
    this.uiRoot = path.join(dist, "ui");
    this.assetsRoot = path.join(dist, "assets");
    this.hub = new SseHub(opts.activity);
    this.server.on("request", (req, res) => void this.handle(req, res));
  }

  /** Push one live event to the connected Screens. Never throws. */
  publish(event: Parameters<SseHub["broadcast"]>[0]): void {
    try {
      this.hub.broadcast(event);
    } catch {
      // A broadcast failure never reaches the tool.
    }
  }

  private send(res: ServerResponse, status: number, body: string | Buffer, contentType: string, method: string): void {
    const headers: Record<string, string> = { ...SECURITY_HEADERS, "Content-Type": contentType };
    res.writeHead(status, headers);
    if (method !== "HEAD") res.write(body);
    res.end();
  }

  private empty(res: ServerResponse, status: number): void {
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": "0",
    };
    res.writeHead(status, headers);
    res.end();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.closed) {
      this.empty(res, 503);
      return;
    }
    const host = req.headers.host;
    const method = req.method ?? "GET";
    let pathOnly = "/";
    let queryToken: string | null = null;
    try {
      // The Host header is trusted only after the guard checks it; parsing
      // the URL with it cannot reach anywhere.
      const parsed = new URL(req.url ?? "/", `http://${host ?? "127.0.0.1"}`);
      pathOnly = parsed.pathname;
      queryToken = parsed.searchParams.get("t");
    } catch {
      this.empty(res, 403);
      return;
    }
    const guard = checkRequest({
      token: this.token,
      port: this.port,
      host,
      method,
      path: pathOnly,
      queryToken,
      cookieHeader: req.headers.cookie,
    });
    if (!guard.ok) {
      this.empty(res, guard.status);
      return;
    }
    if (guard.redirect !== undefined) {
      res.writeHead(302, {
        ...SECURITY_HEADERS,
        "Set-Cookie": `${cookieName(this.port)}=${this.token}; HttpOnly; SameSite=Strict; Path=/`,
        Location: guard.redirect,
      });
      res.end();
      return;
    }
    try {
      if (pathOnly === "/events") {
        // Only GET streams. A HEAD request gets the SSE headers and ends;
        // it must not register a client or start a heartbeat.
        if (method !== "GET") {
          for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
          });
          res.end();
          return;
        }
        for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
        this.hub.add(res, req.headers["last-event-id"] as string | undefined);
        return;
      }
      if (pathOnly === "/api/session") {
        this.json(res, method, buildSession(this.activity, this.mode));
        return;
      }
      if (pathOnly === "/api/live") {
        this.json(res, method, buildLive(this.activity, this.mode));
        return;
      }
      if (pathOnly === "/api/repos") {
        this.json(res, method, await readHome(this.hadesHome, this.activity, this.env));
        return;
      }
      if (pathOnly === "/api/cerberus") {
        this.json(res, method, await readCerberus(this.hadesHome, this.activity, this.env));
        return;
      }
      // Window/taskbar icons and the app manifest live with the pages.
      if (ROOT_FILES.has(pathOnly.startsWith("/") ? pathOnly.slice(1) : pathOnly)) {
        await this.file(res, method, this.uiRoot, pathOnly.slice(1));
        return;
      }
      const repoMatch = /^\/api\/repos\/([A-Za-z0-9._-]+)\/(judgment|underworld|archive)$/.exec(pathOnly);
      if (repoMatch !== null) {
        const id = repoMatch[1]!;
        const root = await resolveRepoRoot(this.hadesHome, id);
        if (root === undefined) {
          this.empty(res, 404);
          return;
        }
        const kind = repoMatch[2]!;
        if (kind === "judgment") this.json(res, method, await readJudgment(this.hadesHome, id, root, this.env));
        else if (kind === "underworld") this.json(res, method, await readUnderworld(this.hadesHome, id, root, this.env));
        else this.json(res, method, await readArchive(this.hadesHome, id, root, this.env));
        return;
      }
      if (pathOnly === "/assets" || pathOnly.startsWith("/assets/")) {
        const rel = pathOnly.slice("/assets/".length);
        await this.file(res, method, this.assetsRoot, rel);
        return;
      }
      const name = pathOnly.startsWith("/") ? pathOnly.slice(1) : pathOnly;
      if (UI_PAGES.has(name) || name === "app.js" || name === "data.js" || name.startsWith("fonts/")) {
        await this.file(res, method, this.uiRoot, name);
        return;
      }
      this.empty(res, 404);
    } catch (error) {
      this.json(res, method, { error: oneLine(error, this.env) }, 500);
    }
  }

  private json(res: ServerResponse, method: string, body: unknown, status = 200): void {
    const redacted = redactDeep(body, makeSecretRedactor(this.env));
    this.send(res, status, JSON.stringify(redacted), "application/json; charset=utf-8", method);
  }

  private async file(res: ServerResponse, method: string, root: string, rel: string): Promise<void> {
    const found = await resolveStaticFile(root, rel);
    if ("error" in found) {
      this.empty(res, 404);
      return;
    }
    const bytes = await readFile(found.file);
    const headers: Record<string, string> = { ...SECURITY_HEADERS, "Content-Type": found.contentType };
    res.writeHead(200, headers);
    if (method !== "HEAD") res.write(bytes);
    res.end();
  }

  /** End the streams and close the listener (at most 1 s), then resolve. */
  async close(): Promise<void> {
    this.closed = true;
    this.hub.close();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 1000);
      timer.unref?.();
      this.server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function oneLine(error: unknown, env: NodeJS.ProcessEnv): string {
  const redacted = makeSecretRedactor(env).text(error instanceof Error ? error.message : String(error));
  return redacted.split("\n")[0]!.slice(0, 300);
}

export interface StartedDashboard {
  dashboard: DashboardServer;
  release: () => void;
}

/**
 * Start the Dashboard server on `127.0.0.1` with a random free port and a
 * new random 32-byte (base64url) Session token. Throws when the socket
 * cannot be opened; the caller logs once and keeps serving tools.
 */
export async function startDashboard(opts: DashboardStartOptions): Promise<StartedDashboard> {
  const token = randomBytes(32).toString("base64url");
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("the dashboard listener did not return a port");
  }
  const dashboard = new DashboardServer(server, {
    activity: opts.activity,
    hadesHome: opts.hadesHome,
    env: opts.env ?? process.env,
    mode: opts.mode,
    port: address.port,
    token,
  });
  const release = opts.activity.onEvent((event) => dashboard.publish(event));
  return { dashboard, release };
}
