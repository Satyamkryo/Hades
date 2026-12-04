import { abortExternalToolDownloads, defaultHadesHome, makeSecretRedactor } from "@hades/engine";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ActivityLog } from "./dashboard/activity/log.js";
import { startDashboard, type DashboardServer } from "./dashboard/server/http.js";
import { readDashboardMode } from "./dashboard/window/mode.js";
import { AppWindow, defaultLauncher } from "./dashboard/window/open.js";
import { cleanEnv } from "./env.js";
import { log } from "./log.js";
import { redactDeep } from "./redact.js";
import { createHadesServer } from "./server.js";

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function main(): Promise<void> {
  cleanEnv(process.env);
  const mode = readDashboardMode(process.env);
  const activity = await ActivityLog.create({ hadesHome: defaultHadesHome(), env: process.env, mode });
  // The Dashboard server listens on 127.0.0.1 only. A start failure is
  // logged once (port named, token never) and the tools keep working.
  let dashboard: DashboardServer | undefined;
  let dashboardRelease: (() => void) | undefined;
  let dashboardReason: string | undefined;
  if (mode !== "off") {
    try {
      const started = await startDashboard({ activity, hadesHome: defaultHadesHome(), env: process.env, mode });
      dashboard = started.dashboard;
      dashboardRelease = started.release;
    } catch (error) {
      const redactor = makeSecretRedactor(process.env);
      dashboardReason = redactDeep(`the dashboard server could not start: ${describe(error)}`, redactor);
      log("error", dashboardReason);
    }
  } else {
    dashboardReason = "HADES_DASHBOARD=off";
  }
  const appWindow = new AppWindow({
    mode,
    url: dashboard?.url,
    hadesHome: defaultHadesHome(),
    env: process.env,
    ...(dashboardReason !== undefined ? { unavailableReason: dashboardReason } : {}),
    launcher: defaultLauncher,
  });
  const { server, slot, judgmentSlots, wardingSlots } = createHadesServer({ env: process.env, activity, dashboard: appWindow });

  let shuttingDown = false;
  async function shutdown(reason: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log("info", `shutting down: ${reason}`);
    await Promise.all([slot.abortAll(reason), judgmentSlots.abortAll(reason), wardingSlots.abortAll(reason)]);
    // A running download stops and its partial files are removed on exit.
    await abortExternalToolDownloads();
    dashboardRelease?.();
    if (dashboard !== undefined) await dashboard.close();
    activity.close();
    await activity.flush();
    process.exit(0);
  }

  process.on("unhandledRejection", (error: unknown) => {
    log("error", `unhandled rejection: ${describe(error)}`);
  });
  process.on("uncaughtException", (error: unknown) => {
    log("error", `uncaught exception: ${describe(error)}`);
  });
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("end", () => void shutdown("host disconnected"));
  process.stdin.on("close", () => void shutdown("host disconnected"));

  const transport = new StdioServerTransport();
  transport.onclose = () => void shutdown("host disconnected");
  await server.connect(transport);
  log("info", "hades MCP server ready");
}

main().catch((error: unknown) => {
  log("error", `startup failed: ${describe(error)}`);
  process.exitCode = 1;
});
