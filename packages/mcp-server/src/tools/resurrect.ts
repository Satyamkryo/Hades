import { HadesAbortError, resurrect, saveReport, validateRepo, type LlmClient } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { shapeReport } from "../budget.js";
import { log } from "../log.js";
import { createProgressSink } from "../progress.js";
import { RunSlot } from "../run-slot.js";
import { secrets } from "../env.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";
import { SUGGESTED_TESTS_NOTE, suggestedTestSchema, testContextSchema } from "./entry-schema.js";

const inputSchema = z.strictObject({
  repo: z.string().min(1),
  limit: z.number().int().positive().optional(),
  shas: z.array(z.string().regex(/^[0-9a-fA-F]{7,40}$/)).min(1).max(50).optional(),
  suggestTests: z.boolean().optional(),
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

const totalsSchema = z.object({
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
});

const outputSchema = z.object({
  status: z.string(),
  confirmation: z.string(),
  baseSha: z.string(),
  entries: z.array(shapedEntrySchema),
  unguarded: z.array(unguardedSchema),
  totals: totalsSchema,
  warnings: z.array(z.string()),
  baseline: z
    .object({
      passed: z.boolean().optional(),
      reason: z.string().optional(),
      excerpt: z.string(),
      truncated: z.boolean().optional(),
    })
    .optional(),
  reportPath: z.string().nullable(),
  note: z.string().optional(),
});

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function chosenBy(confirmation: string): string {
  if (confirmation === "host") return "the host";
  if (confirmation === "llm") return "the LLM";
  return "rules (no LLM configured)";
}

export function registerResurrect(server: McpServer, deps: ServerDeps, slot: RunSlot): void {
  defineTool(
    server,
    {
      name: "resurrect",
      description:
        "Run a Summoning: undo past bug fixes one at a time in a temporary git worktree and run the repo's own test command to see which the tests miss. Runs repo scripts and may take minutes; never changes your working tree. Saves the report under ~/.hades/<repo-id>/reports. Escaped souls come with Test context; with suggestTests an LLM (HADES_LLM_* or injected) also suggests a test for each. Suggested tests are shown in the result and never added to your repo.",
      input: inputSchema,
      output: outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      run: async (args, ctx) => {
        const validated = await validateRepo(args.repo);
        const handle = slot.acquire(validated.repo);
        // An MCP cancel aborts the slot signal, so the engine stops and cleans
        // up; release still runs in `finally` after the engine settles.
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) {
          handle.abort();
        } else {
          ctx.signal.addEventListener("abort", onAbort, { once: true });
        }
        try {
          const sink = createProgressSink(ctx, slot);
          const report = await resurrect(
            validated.repo,
            {
              limit: args.limit ?? (args.shas !== undefined ? undefined : 5),
              ...(args.shas !== undefined ? { shas: args.shas } : {}),
              ...(args.suggestTests === true ? { suggestTests: true } : {}),
            },
            {
              signal: handle.signal,
              onProgress: sink,
              // Kept as null at runtime when forced off; the engine treats null as none.
              ...(ctx.deps.llm !== undefined ? { llm: ctx.deps.llm as LlmClient | undefined } : {}),
            },
          );

          let reportPath: string | null;
          let saveWarning: string | undefined;
          try {
            reportPath =
              ctx.deps.hadesHome !== undefined
                ? await saveReport(report, { hadesHome: ctx.deps.hadesHome })
                : await saveReport(report);
          } catch (error) {
            reportPath = null;
            saveWarning = `Failed to save the report: ${error instanceof Error ? error.message : String(error)}`;
          }

          const shaped = shapeReport(report, reportPath, secrets(ctx.deps.env ?? process.env));
          // `shaped.warnings` already holds the report's own warnings.
          const warnings =
            saveWarning !== undefined ? [...shaped.warnings, saveWarning] : [...shaped.warnings];
          const data = {
            status: shaped.status,
            confirmation: shaped.confirmation,
            baseSha: shaped.baseSha,
            entries: shaped.entries,
            unguarded: shaped.unguarded,
            totals: shaped.totals,
            warnings,
            ...(shaped.baseline !== undefined ? { baseline: shaped.baseline } : {}),
            reportPath,
            ...(shaped.note !== undefined ? { note: shaped.note } : {}),
          };

          const name = validated.repo.split(/[\\/]/).pop() ?? validated.repo;
          const lines: string[] = [];
          if (shaped.status === "baseline-failed") {
            lines.push(`Summoning of ${name} at ${shortSha(shaped.baseSha)}: baseline failed.`);
            // The reason and excerpt come from the repo's own test run.
            lines.push(UNTRUSTED_LABEL);
            lines.push(`Baseline failed: ${shaped.baseline?.reason ?? "unknown reason"}`);
            if (shaped.baseline?.excerpt) lines.push(shaped.baseline.excerpt);
          } else if (shaped.status === "no-tests") {
            lines.push(`Summoning of ${name} at ${shortSha(shaped.baseSha)}: no test suite.`);
            lines.push(`No test suite. ${shaped.totals.unguarded} past fixes are unguarded.`);
            for (const fix of shaped.unguarded.slice(0, 10)) {
              lines.push(
                `  unguarded ${shortSha(fix.sha)} ${quote(fix.message)} [${fix.files.join(", ")}]`,
              );
            }
            if (shaped.unguarded.length > 10) {
              lines.push(`…and ${shaped.unguarded.length - 10} more (see structured result)`);
            }
          } else {
            lines.push(
              `Summoning of ${name} at ${shortSha(shaped.baseSha)}: ${shaped.entries.length} fixes, chosen by ${chosenBy(shaped.confirmation)}`,
            );
            lines.push(
              `Escaped soul: ${shaped.totals.escaped} · Buried: ${shaped.totals.buried} · Lost: ${shaped.totals.lost}`,
            );
            const escaped = shaped.entries.filter((e) => e.label === "escaped");
            const lost = shaped.entries.filter((e) => e.label === "lost");
            if (escaped.length > 0 || lost.length > 0) {
              lines.push(UNTRUSTED_LABEL);
            }
            for (const entry of escaped.slice(0, 10)) {
              const suggested = entry.suggestedTest !== undefined ? ` · suggested test: ${entry.suggestedTest.path}` : "";
              lines.push(`  Escaped soul ${shortSha(entry.sha)} ${quote(entry.message)}${suggested}`);
            }
            for (const entry of lost.slice(0, 5)) {
              lines.push(
                `  Lost ${shortSha(entry.sha)}${entry.lostReason !== undefined ? ` (${entry.lostReason})` : ""}`,
              );
            }
            if (escaped.length > 10 || lost.length > 5) {
              lines.push(`…and more (see structured result)`);
            }
          }
          lines.push(
            reportPath === null
              ? `The Underworld report: not saved (${saveWarning ?? "unknown error"})`
              : `The Underworld report: ${reportPath}`,
          );
          for (const warning of warnings) {
            lines.push(`Warning: ${warning}`);
          }
          // The reminder that tests are only shown stays in the summary however long it gets.
          const showsTests = args.suggestTests === true || shaped.entries.some((e) => e.suggestedTest !== undefined);
          const fixed = showsTests ? [SUGGESTED_TESTS_NOTE] : [];
          const room = 15 - fixed.length;
          const summary =
            lines.length > room
              ? [...lines.slice(0, room - 1), `…and ${lines.length - (room - 1)} more (see structured result)`, ...fixed].join("\n")
              : [...lines, ...fixed].join("\n");
          return { data, summary };
        } catch (error) {
          if (
            error instanceof HadesAbortError ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            // One stderr line for the cancelled run; the engine removed the
            // worktrees before this propagated, so no report is saved.
            log("error", `resurrect cancelled for ${validated.repo}`);
          }
          throw error;
        } finally {
          ctx.signal.removeEventListener("abort", onAbort);
          handle.release();
        }
      },
    },
    deps,
  );
}
