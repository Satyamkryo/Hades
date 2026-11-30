import path from "node:path";
import { askHistory, makeSecretFileMatcher } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { shapeHistory } from "../budget.js";
import { secrets } from "../env.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";

const isSecretFile = makeSecretFileMatcher();

const inputSchema = z
  .strictObject({
    repo: z.string().min(1),
    file: z.string().min(1),
    lines: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
    symbol: z.string().min(1).max(200).optional(),
  })
  .superRefine((args, ctx) => {
    const { file } = args;
    if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) {
      ctx.addIssue({ code: "custom", message: "Invalid file: absolute paths are not allowed" });
    }
    if (file.split(/[\\/]/).some((segment) => segment === "..")) {
      ctx.addIssue({ code: "custom", message: "Invalid file: path escapes the repo" });
    }
    if (isSecretFile(file)) {
      ctx.addIssue({ code: "custom", message: `Hades does not read secret files: ${file}` });
    }
    if (args.lines !== undefined && args.lines[0]! > args.lines[1]!) {
      ctx.addIssue({ code: "custom", message: "Invalid lines: start must be <= end" });
    }
  });

const commitSchema = z.object({
  sha: z.string(),
  message: z.string(),
  author: z.string(),
  date: z.string(),
  diff: z.string(),
  diffTruncated: z.boolean(),
  foundBy: z.array(z.string()),
  summaryOnly: z.boolean().optional(),
});

const echoSchema = z.object({
  sha: z.string(),
  confidence: z.string(),
  text: z.string(),
});

const blameSchema = z.object({
  start: z.number(),
  end: z.number(),
  sha: z.string(),
});

const outputSchema = z.object({
  repo: z.string(),
  file: z.string(),
  headSha: z.string().nullable(),
  commits: z.array(commitSchema),
  echoes: z.array(echoSchema),
  blame: z.array(blameSchema),
  host: z.object({ mode: z.string() }).passthrough(),
  warnings: z.array(z.string()),
  truncated: z.object({ commits: z.number(), blameRanges: z.number().optional(), note: z.string() }).optional(),
});

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function registerAskHistory(server: McpServer, deps: ServerDeps): void {
  defineTool(server, {
    name: "ask_history",
    description:
      "Explain the history of a file, line range or symbol with cited echoes. Reads git and, for repos on GitHub or GitHub Enterprise, that host's API (read only); caches under ~/.hades.",
    input: inputSchema,
    output: outputSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (args, ctx) => {
      const answer = await askHistory(
        args.repo,
        args.file,
        {
          ...(args.lines !== undefined ? { lines: args.lines } : {}),
          ...(args.symbol !== undefined ? { symbol: args.symbol } : {}),
          excerptChars: 2048,
        },
        {
          ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
          env: ctx.deps.env ?? process.env,
          ...(ctx.deps.llm !== undefined ? { llm: ctx.deps.llm } : {}),
          ...(ctx.deps.host !== undefined ? { host: ctx.deps.host } : {}),
        },
      );
      const shaped = shapeHistory(answer, secrets(ctx.deps.env ?? process.env));
      const data = {
        repo: shaped.repo,
        file: shaped.file,
        headSha: shaped.headSha,
        commits: shaped.commits.map((commit) => ({
          sha: commit.sha,
          message: commit.message,
          author: commit.author,
          date: commit.date,
          diff: commit.diff,
          diffTruncated: commit.diffTruncated,
          foundBy: [...commit.foundBy],
          ...(commit.summaryOnly === true ? { summaryOnly: true as const } : {}),
        })),
        echoes: shaped.echoes.map((echo) => ({
          sha: echo.sha,
          confidence: echo.confidence,
          text: echo.text,
        })),
        blame: shaped.blame.map((range) => ({ start: range.start, end: range.end, sha: range.sha })),
        host: shaped.host,
        warnings: shaped.warnings,
        ...(shaped.truncated !== undefined ? { truncated: shaped.truncated } : {}),
      };
      const lines: string[] = [
        `History of ${shaped.file} in ${shaped.repo}: ${shaped.commits.length} commits, ${shaped.echoes.length} echoes.`,
      ];
      if (shaped.echoes.length > 0) {
        lines.push(UNTRUSTED_LABEL);
      }
      const shown = shaped.echoes.slice(0, 10);
      for (const echo of shown) {
        lines.push(`  ${shortSha(echo.sha)} ${echo.confidence} ${quote(echo.text)}`);
      }
      if (shaped.echoes.length > shown.length) {
        lines.push(`…and ${shaped.echoes.length - shown.length} more (see structured result)`);
      }
      for (const warning of shaped.warnings) {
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
