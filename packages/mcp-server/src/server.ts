import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { INSTRUCTIONS } from "./instructions.js";
import { JudgmentSlots } from "./judgment-slot.js";
import { RunSlot } from "./run-slot.js";
import type { ServerDeps } from "./tool-kit.js";
import { registerAskHistory } from "./tools/ask-history.js";
import { registerHadesGuide } from "./tools/hades-guide.js";
import { registerJudge } from "./tools/judge.js";
import { registerJudgmentReport } from "./tools/judgment-report.js";
import { registerSubmitOmens } from "./tools/submit-omens.js";
import { registerRankHaunted } from "./tools/rank-haunted.js";
import { registerResurrect } from "./tools/resurrect.js";
import { registerResurrectionReport } from "./tools/resurrection-report.js";
import { registerSummon } from "./tools/summon.js";

export type { ServerDeps };

/** Build the Hades MCP server with the read-only tools, `resurrect` and the three Judgment tools registered. */
export function createHadesServer(deps: Partial<ServerDeps> = {}): {
  server: McpServer;
  deps: ServerDeps;
  slot: RunSlot;
  judgmentSlots: JudgmentSlots;
} {
  const resolved: ServerDeps = { ...deps };
  const server = new McpServer({ name: "hades", version: "0.0.0" }, { instructions: INSTRUCTIONS });
  const slot = new RunSlot();
  const judgmentSlots = new JudgmentSlots();
  registerSummon(server, resolved);
  registerResurrectionReport(server, resolved);
  registerAskHistory(server, resolved);
  registerRankHaunted(server, resolved);
  registerHadesGuide(server, resolved);
  registerResurrect(server, resolved, slot);
  registerJudge(server, resolved, judgmentSlots, slot);
  registerSubmitOmens(server, resolved);
  registerJudgmentReport(server, resolved);
  return { server, deps: resolved, slot, judgmentSlots };
}
