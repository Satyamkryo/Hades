import { rankHaunted } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { defineTool, type ServerDeps } from "../tool-kit.js";

const inputSchema = z.strictObject({
  repo: z.string().min(1),
});

const hauntedFileSchema = z.object({
  path: z.string(),
  score: z.number(),
  fixes: z.number(),
  reverts: z.number(),
  churn: z.number(),
  fixShas: z.array(z.string()),
  revertShas: z.array(z.string()),
  escapedSouls: z.array(z.string()).optional(),
});

const outputSchema = z.object({
  repo: z.string(),
  headSha: z.string().nullable(),
  commitsScanned: z.number(),
  files: z.array(hauntedFileSchema),
  report: z.string().optional(),
  warnings: z.array(z.string()),
});

export function registerRankHaunted(server: McpServer, deps: ServerDeps): void {
  defineTool(server, {
    name: "rank_haunted",
    description:
      "Rank files by past fixes, reverts and Escaped souls. Reads git history and saved reports. May tidy Hades's own storage under ~/.hades (moving legacy reports into this repo's folder); never changes the repo.",
    input: inputSchema,
    output: outputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const hauntedDeps = ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {};
      const report = await rankHaunted(args.repo, {}, hauntedDeps);
      const data = {
        repo: report.repo,
        headSha: report.headSha,
        commitsScanned: report.commitsScanned,
        files: report.files,
        ...(report.report !== undefined ? { report: report.report } : {}),
        warnings: report.warnings,
      };
      const lines: string[] = [
        `Haunted files in ${report.repo}: ${report.files.length} files from ${report.commitsScanned} commits.`,
      ];
      const shown = report.files.slice(0, 10);
      for (const file of shown) {
        const souls = file.escapedSouls?.length ?? 0;
        lines.push(
          `  ${file.path} score=${file.score.toFixed(1)} fixes=${file.fixes} reverts=${file.reverts} escaped=${souls}`,
        );
      }
      if (report.files.length > shown.length) {
        lines.push(`…and ${report.files.length - shown.length} more (see structured result)`);
      }
      for (const warning of report.warnings) {
        lines.push(`Warning: ${warning}`);
      }
      const summary =
        lines.length > 15
          ? [...lines.slice(0, 14), `…and ${lines.length - 14} more (see structured result)`].join("\n")
          : lines.join("\n");
      return { data, summary };
    },
  }, deps);
}
