import { readLatestReport } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { shapeReport } from "../budget.js";
import { secrets } from "../env.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";
import { SUGGESTED_TESTS_NOTE, suggestedTestSchema, testContextSchema } from "./entry-schema.js";

const inputSchema = z.strictObject({
  repo: z.string().min(1),
});

const shapedEntrySchema = z.object({
  sha: z.string(),
  message: z.string(),
  matchedRules: z.array(z.string()),
  llmReason: z.string(),
  filesReverted: z.array(z.string()),
  filesRevertedOmitted: z.number().optional(),
  label: z.string(),
  lostReason: z.string().optional(),
  testOutputExcerpt: z.string(),
  durationMs: z.number(),
  runs: z.number().optional(),
  truncated: z.boolean().optional(),
  excerptOmitted: z.boolean().optional(),
  testContext: testContextSchema.optional(),
  suggestedTest: suggestedTestSchema.optional(),
});

const unguardedSchema = z.object({
  sha: z.string(),
  message: z.string(),
  matchedRules: z.array(z.string()),
  llmReason: z.string(),
  files: z.array(z.string()),
  filesOmitted: z.number().optional(),
});

const outputSchema = z.object({
  found: z.boolean(),
  path: z.string().optional(),
  name: z.string().optional(),
  ageMs: z.number().optional(),
  baseIsHead: z.boolean().optional(),
  headSha: z.string().nullable().optional(),
  status: z.string().optional(),
  confirmation: z.string().optional(),
  baseSha: z.string().optional(),
  entries: z.array(shapedEntrySchema).optional(),
  unguarded: z.array(unguardedSchema).optional(),
  totals: z
    .object({
      commitsScanned: z.number(),
      candidates: z.number(),
      rejectedByLlm: z.number(),
      llmErrors: z.number(),
      unchecked: z.number(),
      skippedNothingToRevert: z.number().optional(),
      staleCleaned: z.number(),
      processed: z.number(),
      escaped: z.number(),
      buried: z.number(),
      lost: z.number(),
      unguarded: z.number(),
    })
    .optional(),
  warnings: z.array(z.string()),
  baseline: z
    .object({
      reason: z.string().optional(),
      excerpt: z.string(),
      truncated: z.boolean().optional(),
    })
    .optional(),
  note: z.string().optional(),
});

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function registerResurrectionReport(server: McpServer, deps: ServerDeps): void {
  defineTool(server, {
    name: "resurrection_report",
    description:
      "Show the latest saved Summoning report for a repo, with the Test context and Suggested tests of its Escaped souls. Runs nothing. May tidy Hades's own storage under ~/.hades (moving legacy reports into this repo's folder); never changes the repo.",
    input: inputSchema,
    output: outputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const hadesHome = ctx.deps.hadesHome;
      const latest = await readLatestReport(
        args.repo,
        ...(hadesHome !== undefined ? [{ hadesHome }] : []),
      );
      if (!latest.found) {
        const data = { found: false as const, warnings: latest.warnings };
        const lines = [`No Summoning has been run for ${args.repo} yet.`];
        for (const warning of latest.warnings) {
          lines.push(`Warning: ${warning}`);
        }
        return { data, summary: lines.join("\n") };
      }
      const shaped = shapeReport(latest.report, latest.path, secrets(ctx.deps.env ?? process.env));
      const data = {
        found: true as const,
        path: latest.path,
        name: latest.name,
        ageMs: latest.ageMs,
        baseIsHead: latest.baseIsHead,
        headSha: latest.headSha,
        status: shaped.status,
        confirmation: shaped.confirmation,
        baseSha: shaped.baseSha,
        entries: shaped.entries,
        unguarded: shaped.unguarded,
        totals: shaped.totals,
        warnings: [...latest.warnings, ...shaped.warnings],
        ...(shaped.baseline !== undefined ? { baseline: shaped.baseline } : {}),
        ...(shaped.note !== undefined ? { note: shaped.note } : {}),
      };
      const header = `The Underworld report for ${latest.report.repo} at ${shortSha(shaped.baseSha)}`;
      const lines: string[] = [];
      if (shaped.status === "baseline-failed") {
        lines.push(`${header}: baseline failed.`);
        lines.push(UNTRUSTED_LABEL);
        lines.push(`Baseline failed: ${shaped.baseline?.reason ?? "unknown reason"}`);
        if (shaped.baseline?.excerpt) lines.push(shaped.baseline.excerpt);
      } else if (shaped.status === "no-tests") {
        lines.push(`${header}: no test suite.`);
        lines.push(`No test suite. ${shaped.totals.unguarded} past fixes are unguarded.`);
      } else {
        const escaped = shaped.entries.filter((e) => e.label === "escaped");
        lines.push(
          `${header}: ${shaped.entries.length} fixes, chosen by ${shaped.confirmation}.`,
          `Escaped soul: ${shaped.totals.escaped} · Buried: ${shaped.totals.buried} · Lost: ${shaped.totals.lost}`,
        );
        if (escaped.length > 0) {
          lines.push(UNTRUSTED_LABEL);
        }
        const shown = escaped.slice(0, 10);
        for (const entry of shown) {
          const suggested = entry.suggestedTest !== undefined ? ` · suggested test: ${entry.suggestedTest.path}` : "";
          lines.push(`  Escaped soul ${shortSha(entry.sha)} ${quote(entry.message)}${suggested}`);
        }
        if (escaped.length > shown.length) {
          lines.push(`…and ${escaped.length - shown.length} more (see structured result)`);
        }
      }
      lines.push(`The Underworld report: ${latest.path}`);
      for (const warning of data.warnings) {
        lines.push(`Warning: ${warning}`);
      }
      const fixed = shaped.entries.some((e) => e.suggestedTest !== undefined) ? [SUGGESTED_TESTS_NOTE] : [];
      const room = 15 - fixed.length;
      const summary =
        lines.length > room
          ? [...lines.slice(0, room - 1), `…and ${lines.length - (room - 1)} more (see structured result)`, ...fixed].join("\n")
          : [...lines, ...fixed].join("\n");
      return { data, summary };
    },
  }, deps);
}
