import { listCandidates } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";

const inputSchema = z.strictObject({
  repo: z.string().min(1),
});

const candidateSchema = z.object({
  sha: z.string(),
  message: z.string(),
  matchedRules: z.array(z.string()),
  files: z.array(z.string()),
  wouldRevert: z.array(z.string()),
  skippedTests: z.array(z.string()),
  skippedNonCode: z.array(z.string()),
  nothingToRevert: z.boolean(),
});

const outputSchema = z.object({
  repo: z.string(),
  headSha: z.string().nullable(),
  mode: z.string(),
  commitsScanned: z.number(),
  candidates: z.array(candidateSchema),
  warnings: z.array(z.string()),
  note: z.string().optional(),
});

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function registerSummon(server: McpServer, deps: ServerDeps): void {
  defineTool(server, {
    name: "summon",
    description:
      "Preview a Summoning: list past commits that look like bug fixes, with the files each would revert. Reads git history only; runs no tests and writes nothing.",
    input: inputSchema,
    output: outputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args) => {
      const list = await listCandidates(args.repo);
      const data = {
        repo: list.repo,
        headSha: list.headSha,
        mode: list.mode,
        commitsScanned: list.commitsScanned,
        candidates: list.candidates,
        warnings: list.warnings,
        ...(list.mode === "diff-review"
          ? {
              note: "Every scanned commit is listed because the history is small or has few fix-like messages; judge which are bug fixes.",
            }
          : {}),
      };
      const lines: string[] = [
        `Summoning preview of ${list.repo} at ${list.headSha === null ? "empty" : shortSha(list.headSha)}: ${list.candidates.length} fixes, mode ${list.mode}.`,
      ];
      if (list.mode === "diff-review") {
        lines.push(
          "Every scanned commit is listed because the history is small or has few fix-like messages; judge which are bug fixes.",
        );
      }
      if (list.candidates.length > 0) {
        lines.push(UNTRUSTED_LABEL);
      }
      const shown = list.candidates.slice(0, 12);
      for (const candidate of shown) {
        const marker = candidate.nothingToRevert ? "[nothing to revert]" : `[revert: ${candidate.wouldRevert.join(", ")}]`;
        lines.push(`  ${shortSha(candidate.sha)} ${quote(candidate.message)} ${marker}`);
      }
      if (list.candidates.length > shown.length) {
        lines.push(`…and ${list.candidates.length - shown.length} more (see structured result)`);
      }
      for (const warning of list.warnings) {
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
