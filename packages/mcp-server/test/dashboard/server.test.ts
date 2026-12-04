import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { ActivityLog } from "../../src/dashboard/activity/log.js";
import { startDashboard, type DashboardServer } from "../../src/dashboard/server/http.js";
import { setupCleanEnv } from "../helpers/env.js";

setupCleanEnv();

const homes: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function getText(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const out: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(res.headers)) out[k] = Array.isArray(v) ? v.join(", ") : v;
        resolve({ status: res.statusCode ?? 0, headers: out, body: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}

function openStream(url: string, cookie: string): Promise<{ close: () => void; next: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    const req = get(url, { headers: { Cookie: cookie } }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`stream status ${res.statusCode}`));
        return;
      }
      let buffer = "";
      const waiters: ((text: string) => void)[] = [];
      res.on("data", (c: Buffer) => {
        buffer += c.toString("utf8");
        const idx = buffer.indexOf("\n\n");
        if (idx >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const waiter = waiters.shift();
          if (waiter !== undefined) waiter(frame);
        }
      });
      resolve({
        close: () => res.destroy(),
        next: () =>
          new Promise<string>((done) => {
            const idx = buffer.indexOf("\n\n");
            if (idx >= 0) {
              const frame = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              done(frame);
            } else {
              waiters.push(done);
            }
          }),
      });
    });
    req.on("error", reject);
  });
}

describe("dashboard server", () => {
  it("after the token redirect, /api/live returns the running call and /events delivers a new event", async () => {
    const hadesHome = mkdtempSync(`${tmpdir()}/hades-home-`);
    homes.push(hadesHome);
    const activity = await ActivityLog.create({ hadesHome, env: {} });
    const { dashboard, release } = await startDashboard({ activity, hadesHome, env: {}, mode: "auto" });
    closers.push(async () => {
      release();
      await dashboard.close();
    });
    const base = `http://127.0.0.1:${dashboard.port}`;
    // The first request carries the token in `t` and is answered with a
    // per-port cookie plus a redirect to the Live Screen.
    const first = await getText(`${base}/?t=${dashboard.token}`);
    expect(first.status).toBe(302);
    const setCookie = first.headers["set-cookie"] ?? "";
    expect(setCookie).toContain(`hades_${dashboard.port}=${dashboard.token}`);
    expect(setCookie).toContain("HttpOnly");
    const cookie = setCookie.split(";")[0]!;
    // A tool-start makes the call visible as the running call of /api/live.
    activity.emit({ kind: "tool-start", callId: "c-test-1", tool: "judge", inputs: { target: "uncommitted" } });
    const live = await getText(`${base}/api/live`, { Cookie: cookie });
    expect(live.status).toBe(200);
    expect(live.headers["content-security-policy"]).toContain("default-src 'self'");
    const snapshot = JSON.parse(live.body) as { session: { id: string }; running: { tool: string } | null };
    expect(snapshot.session.id).toBe(activity.sessionId);
    expect(snapshot.running?.tool).toBe("judge");
    // An event emitted after the stream opened arrives with its sequence id.
    const stream = await openStream(`${base}/events`, cookie);
    try {
      activity.emit({ kind: "phase", callId: "c-test-1", step: "sort", fields: { files: 3 } });
      const frame = await stream.next();
      expect(frame).toContain("event: activity");
      expect(frame).toContain('"step":"sort"');
      const idLine = frame.split("\n").find((l) => l.startsWith("id: "))!;
      expect(Number.parseInt(idLine.slice(4), 10)).toBeGreaterThan(0);
    } finally {
      stream.close();
    }
    const typed: DashboardServer = dashboard;
    expect(typed.port).toBeGreaterThan(0);
    await activity.flush();
  });

  it("serves window/taskbar icons and the manifest with the right content types", async () => {
    const hadesHome = mkdtempSync(`${tmpdir()}/hades-home-`);
    homes.push(hadesHome);
    const activity = await ActivityLog.create({ hadesHome, env: {} });
    const { dashboard, release } = await startDashboard({ activity, hadesHome, env: {}, mode: "auto" });
    closers.push(async () => {
      release();
      await dashboard.close();
    });
    const base = `http://127.0.0.1:${dashboard.port}`;
    const first = await getText(`${base}/?t=${dashboard.token}`);
    expect(first.status).toBe(302);
    const cookie = (first.headers["set-cookie"] ?? "").split(";")[0]!;
    for (const [file, contentType] of [
      ["icon-32.png", "image/png"],
      ["icon-192.png", "image/png"],
      ["icon-512.png", "image/png"],
      ["favicon.ico", "image/x-icon"],
      ["manifest.webmanifest", "application/manifest+json"],
    ] as const) {
      const res = await getText(`${base}/${file}`, { Cookie: cookie });
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe(contentType);
      expect(res.body.length).toBeGreaterThan(0);
    }
    const manifest = JSON.parse((await getText(`${base}/manifest.webmanifest`, { Cookie: cookie })).body) as {
      name: string; short_name: string; icons: { purpose: string }[];
    };
    expect(manifest).toMatchObject({ name: "Hades", short_name: "Hades" });
    expect(manifest.icons.map((i) => i.purpose)).toEqual(["any", "any"]);
    // Without the session cookie the guard refuses them, like every page.
    const denied = await getText(`${base}/icon-32.png`);
    expect(denied.status).toBe(403);
    await activity.flush();
  });
});
