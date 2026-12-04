import { abortExternalToolDownloads } from "@hades/engine";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { cleanEnv } from "./env.js";
import { log } from "./log.js";
import { createHadesServer } from "./server.js";

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function main(): Promise<void> {
  cleanEnv(process.env);
  const { server, slot, judgmentSlots, wardingSlots } = createHadesServer({ env: process.env });

  let shuttingDown = false;
  async function shutdown(reason: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log("info", `shutting down: ${reason}`);
    await Promise.all([slot.abortAll(reason), judgmentSlots.abortAll(reason), wardingSlots.abortAll(reason)]);
    // A running download stops and its partial files are removed on exit.
    await abortExternalToolDownloads();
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
