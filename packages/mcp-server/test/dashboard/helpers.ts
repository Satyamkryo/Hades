import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { startDashboard } from "../../src/dashboard/server/http.js";
import type { ActivityLog } from "../../src/dashboard/activity/log.js";

/** Start a Dashboard server for tests; caller must `await close()`. */
export async function startTestServer(activity: ActivityLog, hadesHome: string): Promise<{
  port: number;
  cookie: string;
  close: () => Promise<void>;
}> {
  const { dashboard, release } = await startDashboard({ activity, hadesHome, env: {}, mode: "auto" });
  const first = await httpGet(`http://127.0.0.1:${dashboard.port}/?t=${dashboard.token}`);
  const setCookie = first.headers["set-cookie"] ?? "";
  const cookie = setCookie.split(";")[0]!;
  return {
    port: dashboard.port,
    cookie,
    close: async () => {
      release();
      await dashboard.close();
    },
  };
}

export function httpGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | undefined>; body: string }> {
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

export function tempHome(homes: string[]): string {
  const home = mkdtempSync(`${tmpdir()}/hades-home-`);
  homes.push(home);
  return home;
}

export function cleanupHomes(homes: string[]): void {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
}
