import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { INSTRUCTIONS } from "./instructions.js";
import { RunSlot } from "./run-slot.js";
import type { ServerDeps } from "./tool-kit.js";
import { registerAskHistory } from "./tools/ask-history.js";
import { registerHadesGuide } from "./tools/hades-guide.js";
import { registerRankHaunted } from "./tools/rank-haunted.js";
import { registerResurrect } from "./tools/resurrect.js";
import { registerResurrectionReport } from "./tools/resurrection-report.js";
import { registerSummon } from "./tools/summon.js";

export type { ServerDeps };

/** Build the Hades MCP server with the read-only tools and `resurrect` registered. */
export function createHadesServer(deps: Partial<ServerDeps> = {}): {
  server: McpServer;
  deps: ServerDeps;
  slot: RunSlot;
} {
  const resolved: ServerDeps = { ...deps };
  const server = new McpServer({ name: "hades", version: "0.0.0" }, { instructions: INSTRUCTIONS });
  const slot = new RunSlot();
  registerSummon(server, resolved);
  registerResurrectionReport(server, resolved);
  registerAskHistory(server, resolved);
  registerRankHaunted(server, resolved);
  registerHadesGuide(server, resolved);
  registerResurrect(server, resolved, slot);
  return { server, deps: resolved, slot };
}
