import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { ActivityLog } from "../../src/dashboard/activity/log.js";
import { startDashboard } from "../../src/dashboard/server/http.js";
import { setupCleanEnv } from "../helpers/env.js";

setupCleanEnv();

const homes: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function rawRequest(port: number, host: string, path: string, cookie?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${cookie !== undefined ? `Cookie: ${cookie}\r\n` : ""}Connection: close\r\n\r\n`,
      );
    });
    let text = "";
    socket.on("data", (c: Buffer) => {
      text += c.toString("utf8");
    });
    socket.on("close", () => {
      const headEnd = text.indexOf("\r\n\r\n");
      const head = headEnd >= 0 ? text.slice(0, headEnd) : text;
      const body = headEnd >= 0 ? text.slice(headEnd + 4) : "";
      const status = Number.parseInt(head.split("\r\n")[0]!.split(" ")[1]!, 10);
      resolve({ status, body });
    });
    socket.on("error", reject);
  });
}

describe("dashboard guard", () => {
  it("a missing or wrong token, or a foreign Host, gets 403 with an empty body", async () => {
    const hadesHome = mkdtempSync(`${tmpdir()}/hades-home-`);
    homes.push(hadesHome);
    const activity = await ActivityLog.create({ hadesHome, env: {} });
    const { dashboard, release } = await startDashboard({ activity, hadesHome, env: {}, mode: "auto" });
    closers.push(async () => {
      release();
      await dashboard.close();
    });
    const host = `127.0.0.1:${dashboard.port}`;
    const goodCookie = `hades_${dashboard.port}=${dashboard.token}`;

    // No token at all.
    const missing = await rawRequest(dashboard.port, host, "/api/live");
    expect(missing.status).toBe(403);
    expect(missing.body).toBe("");

    // A wrong token.
    const wrong = await rawRequest(dashboard.port, host, "/api/live", `hades_${dashboard.port}=wrong-token-here`);
    expect(wrong.status).toBe(403);
    expect(wrong.body).toBe("");

    // The token in the query is not enough for data routes either.
    const queryOnly = await rawRequest(dashboard.port, host, `/api/live?t=${dashboard.token}`);
    expect(queryOnly.status).toBe(403);
    expect(queryOnly.body).toBe("");

    // Another loopback name for the same port is still foreign.
    const local = await rawRequest(dashboard.port, `localhost:${dashboard.port}`, "/api/live", goodCookie);
    expect(local.status).toBe(403);
    expect(local.body).toBe("");

    // The right token on another port's Host is still foreign.
    const other = await rawRequest(dashboard.port, "127.0.0.1:1", "/api/live", goodCookie);
    expect(other.status).toBe(403);
    expect(other.body).toBe("");

    // The right cookie on the right Host passes.
    const ok = await rawRequest(dashboard.port, host, "/api/live", goodCookie);
    expect(ok.status).toBe(200);
  });
});
