import { makeSecretRedactor, readWardReport } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { shapeWardPage } from "../budget.js";
import { quote, UNTRUSTED_LABEL } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";
import { wardPageSchema } from "./ward.js";

export const wardReportInput = z
  .object({
    repo: z.string().min(1),
    wardId: z.string().min(1).max(100).optional(),
    page: z.number().int().positive().optional(),
  })
  .strict();

const outputSchema = z.object({
  found: z.boolean(),
  path: z.string().optional(),
  ageMs: z.number().optional(),
  headMatches: z.boolean().optional(),
  page: wardPageSchema.optional(),
  warnings: z.array(z.string()),
});

function summarize(data: z.infer<typeof outputSchema>, repo: string): string {
  const name = repo.split(/[\\/]/).pop() ?? repo;
  if (!data.found || data.page === undefined) {
    const lines = [`No whole-repo Warding has been recorded for ${name} yet.`];
    for (const warning of data.warnings.slice(0, 3)) lines.push(`Warning: ${quote(warning, 200)}`);
    return lines.join("\n");
  }
  const page = data.page;
  const byScanner = (page.totals as { byScanner: Record<string, number> }).byScanner;
  const total = Object.values(byScanner).reduce((a, b) => a + b, 0);
  const lines: string[] = [
    `Warding report for ${name}, page ${page.page} of ${page.pageCount}: ${page.findings.length} of ${total} findings shown.`,
  ];
  for (const warning of page.warnings.slice(0, 3)) lines.push(`Warning: ${quote(warning, 200)}`);
  const shown = page.findings.slice(0, 5);
  if (shown.length > 0) {
    lines.push(UNTRUSTED_LABEL);
    for (const f of shown) {
      const linesRef = f.lines === null ? "" : f.lines[0] === f.lines[1] ? `:${f.lines[0]}` : `:${f.lines[0]}-${f.lines[1]}`;
      lines.push(`  ${f.id} ${f.scanner} ${f.ruleId} ${f.file}${linesRef} ${quote(f.message, 100)}`);
    }
  }
  return lines.join("\n");
}

export function registerWardReport(server: McpServer, deps: ServerDeps): void {
  defineTool(
    server,
    {
      name: "ward_report",
      title: "Read a saved whole-repo Warding",
      description:
        "Show the latest saved whole-repo Warding report for a repo (or one by wardId), in pages. Runs nothing and writes nothing.",
      input: wardReportInput,
      output: outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const result = await readWardReport(
          args.repo,
          {
            ...(args.wardId !== undefined ? { wardId: args.wardId } : {}),
            ...(args.page !== undefined ? { page: args.page } : {}),
          },
          { ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}) },
        );
        if (!result.found) {
          return { data: { found: false as const, warnings: result.warnings }, summary: summarize({ found: false as const, warnings: result.warnings }, args.repo) };
        }
        const { path, ageMs, headMatches, ...page } = result;
        const shaped = shapeWardPage(page, makeSecretRedactor(env));
        const data = { found: true as const, path, ageMs, headMatches, page: shaped, warnings: [] as string[] };
        return { data, summary: summarize(data, args.repo) };
      },
    },
    deps,
  );
}
