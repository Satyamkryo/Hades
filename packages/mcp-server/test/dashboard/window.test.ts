import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ActivityLog } from "../../src/dashboard/activity/log.js";
import { AppWindow } from "../../src/dashboard/window/open.js";
import { connect } from "../helpers/client.js";
import { setupCleanEnv } from "../helpers/env.js";

setupCleanEnv();

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("dashboard app window", () => {
  it("in auto the first tool call starts the launcher once, a second call does not, and hades_dashboard starts it again", async () => {
    const hadesHome = mkdtempSync(`${tmpdir()}/hades-home-`);
    homes.push(hadesHome);
    const url = "http://127.0.0.1:9/?t=fake-token-for-tests";
    const calls: { browser: string; args: string[] }[] = [];
    const appWindow = new AppWindow({
      mode: "auto",
      url,
      hadesHome,
      env: {},
      launcher: (browser, args) => {
        calls.push({ browser, args });
        return true;
      },
      findBrowser: () => "C:\\fake\\edge.exe",
    });
    const activity = await ActivityLog.create({ hadesHome, env: {} });
    const { client, close } = await connect({ hadesHome, env: {}, activity, dashboard: appWindow });
    try {
      const first = await client.callTool({ name: "hades_guide", arguments: { name: "no-such-guide" } });
      expect(first.isError).toBeFalsy();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.browser).toBe("C:\\fake\\edge.exe");
      expect(calls[0]!.args).toEqual([
        `--app=${url}`,
        `--user-data-dir=${path.join(hadesHome, "dashboard-profile")}`,
        "--no-first-run",
        "--no-default-browser-check",
      ]);

      const second = await client.callTool({ name: "hades_guide", arguments: { name: "no-such-guide" } });
      expect(second.isError).toBeFalsy();
      expect(calls).toHaveLength(1);

      const reopened = await client.callTool({ name: "hades_dashboard", arguments: {} });
      expect(reopened.isError).toBeFalsy();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.args[0]).toBe(`--app=${url}`);
      const data = reopened.structuredContent as { started: boolean; url: string };
      expect(data).toMatchObject({ started: true, url });
      await activity.flush();
    } finally {
      await close();
    }
  });

  it("with no browser the first call ends with the note line holding the dashboard URL", async () => {
    const hadesHome = mkdtempSync(`${tmpdir()}/hades-home-`);
    homes.push(hadesHome);
    const url = "http://127.0.0.1:9/?t=fake-token-for-tests";
    const appWindow = new AppWindow({
      mode: "auto",
      url,
      hadesHome,
      env: {},
      launcher: () => {
        throw new Error("must not launch without a browser");
      },
      findBrowser: () => undefined,
    });
    const { client, close } = await connect({ hadesHome, env: {}, dashboard: appWindow });
    try {
      const result = await client.callTool({ name: "hades_guide", arguments: { name: "no-such-guide" } });
      expect(result.isError).toBeFalsy();
      const text = (result.content as { text: string }[])[0]!.text;
      const lastLine = text.split("\n").pop()!;
      expect(lastLine).toContain(url);
      expect(lastLine).toContain("no Edge or Chrome found to open it");
    } finally {
      await close();
    }
  });
});
