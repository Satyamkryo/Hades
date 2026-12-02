import { readLatestVerdict } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { shapeVerdict } from "../budget.js";
import { secrets } from "../env.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";

const inputSchema = z.strictObject({ repo: z.string().min(1) });

const outputSchema = z.object({
  found: z.boolean(),
  path: z.string().optional(),
  ageMs: z.number().optional(),
  headMatches: z.boolean().optional(),
  verdict: z.unknown().optional(),
  omens: z.array(z.unknown()).optional(),
  warnings: z.array(z.string()),
  note: z.string().optional(),
});

export function registerJudgmentReport(server: McpServer, deps: ServerDeps): void {
  defineTool(
    server,
    {
      name: "judgment_report",
      title: "Latest Judgment verdict",
      description:
        "Show the latest saved verdict (accepted Omens) for a Repo, without judging again. Checks that the commits it cites still exist. Reads git only to validate the Repo and check those commits; writes nothing.",
      input: inputSchema,
      output: outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      cancelledMessage: "Judgment was cancelled",
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const latest = await readLatestVerdict(args.repo, {
          ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
        });
        if (!latest.found) {
          const lines = [`No Judgment has been recorded for ${args.repo} yet.`];
          for (const warning of latest.warnings.slice(0, 5)) lines.push(`Warning: ${quote(warning, 200)}`);
          return { data: { found: false as const, warnings: latest.warnings }, summary: lines.join("\n") };
        }
        const shaped = shapeVerdict(latest, secrets(env));
        const c = shaped.verdict.counts;
        const lines: string[] = [
          `Latest Judgment ${shaped.verdict.judgmentId} for ${shaped.verdict.repo}: critical ${c.critical} · warning ${c.warning} · nitpick ${c.nitpick}.`,
          shaped.headMatches ? "HEAD is unchanged since the Judgment." : "HEAD has moved since the Judgment; lines may have shifted.",
        ];
        const important = shaped.omens.filter((o) => o.severity !== "nitpick");
        if (important.length > 0 || shaped.verdict.summary !== undefined) lines.push(UNTRUSTED_LABEL);
        for (const o of important.slice(0, 8)) {
          lines.push(
            `  ${o.severity}${o.escapedSoul ? " · Escaped soul" : ""} ${quote(o.file)} ${o.lines[0]}-${o.lines[1]} ${quote(o.title)}`,
          );
        }
        if (important.length > 8) lines.push(`…and ${important.length - 8} more (see structured result)`);
        if (shaped.verdict.summary !== undefined) lines.push(`  walkthrough: ${quote(shaped.verdict.summary, 200)}`);
        lines.push(`Verdict: ${shaped.path}`);
        for (const warning of shaped.warnings.slice(0, 3)) lines.push(`Warning: ${quote(warning, 200)}`);
        return { data: shaped, summary: lines.slice(0, 15).join("\n") };
      },
    },
    deps,
  );
}
