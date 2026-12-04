import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { INSTRUCTIONS } from "./instructions.js";
import { JudgmentSlots } from "./judgment-slot.js";
import { ArchiveSlots, CerberusSlots, WardingSlots } from "./repo-slots.js";
import { RunSlot } from "./run-slot.js";
import type { ServerDeps } from "./tool-kit.js";
import { registerAskHistory } from "./tools/ask-history.js";
import { registerArchivePreview } from "./tools/archive-preview.js";
import { registerArchiveRemove } from "./tools/archive-remove.js";
import { registerArchiveWrite } from "./tools/archive-write.js";
import { registerCerberusPost } from "./tools/cerberus-post.js";
import { registerCerberusPreview } from "./tools/cerberus-preview.js";
import { registerHadesDashboard } from "./tools/hades-dashboard.js";
import { registerHadesGuide } from "./tools/hades-guide.js";
import { registerJudge } from "./tools/judge.js";
import { registerJudgmentReport } from "./tools/judgment-report.js";
import { registerSubmitOmens } from "./tools/submit-omens.js";
import { registerRankHaunted } from "./tools/rank-haunted.js";
import { registerResurrect } from "./tools/resurrect.js";
import { registerResurrectionReport } from "./tools/resurrection-report.js";
import { registerSummon } from "./tools/summon.js";
import { registerWard } from "./tools/ward.js";
import { registerWardReport } from "./tools/ward-report.js";

export type { ServerDeps };

/** Build the Hades MCP server with the read-only tools, `resurrect`, the three Judgment tools, the two Warding tools, the three Archive tools and the two Cerberus tools registered. */
export function createHadesServer(deps: Partial<ServerDeps> = {}): {
  server: McpServer;
  deps: ServerDeps;
  slot: RunSlot;
  judgmentSlots: JudgmentSlots;
  wardingSlots: WardingSlots;
  archiveSlots: ArchiveSlots;
  cerberusSlots: CerberusSlots;
} {
  const resolved: ServerDeps = { ...deps };
  const server = new McpServer({ name: "hades", version: "0.0.0" }, { instructions: INSTRUCTIONS });
  const slot = new RunSlot();
  const judgmentSlots = new JudgmentSlots();
  const wardingSlots = new WardingSlots();
  const archiveSlots = new ArchiveSlots();
  const cerberusSlots = new CerberusSlots();
  registerSummon(server, resolved);
  registerResurrectionReport(server, resolved);
  registerAskHistory(server, resolved);
  registerRankHaunted(server, resolved);
  registerHadesGuide(server, resolved);
  registerHadesDashboard(server, resolved);
  registerResurrect(server, resolved, slot);
  registerJudge(server, resolved, judgmentSlots, slot);
  registerSubmitOmens(server, resolved);
  registerJudgmentReport(server, resolved);
  registerWard(server, resolved, wardingSlots);
  registerWardReport(server, resolved);
  registerArchivePreview(server, resolved, archiveSlots);
  registerArchiveWrite(server, resolved, archiveSlots);
  registerArchiveRemove(server, resolved, archiveSlots);
  registerCerberusPreview(server, resolved, cerberusSlots);
  registerCerberusPost(server, resolved, cerberusSlots);
  return { server, deps: resolved, slot, judgmentSlots, wardingSlots, archiveSlots, cerberusSlots };
}
