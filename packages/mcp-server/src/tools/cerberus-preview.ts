import { cerberusPreview } from "@hades/cerberus";
import { HadesAbortError, makeSecretRedactor } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RESULT_MAX_BYTES, jsonBytes } from "../budget.js";
import { log } from "../log.js";
import type { CerberusSlots } from "../repo-slots.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";
import { redactDeep } from "../redact.js";

export const cerberusPreviewInput = z
  .object({ judgmentId: z.string().regex(/^j-[0-9a-f]{12}-[0-9a-f]{16}$/) })
  .strict();

const commentSchema = z.object({
  omenId: z.string(),
  path: z.string(),
  side: z.enum(["RIGHT", "LEFT"]),
  line: z.number(),
  startLine: z.number().optional(),
  startSide: z.enum(["RIGHT", "LEFT"]).optional(),
  body: z.string(),
});

const outputSchema = z.object({
  empty: z.boolean(),
  reason: z.string().optional(),
  previewId: z.string().optional(),
  expiresAt: z.string().optional(),
  pullRequest: z.object({ number: z.number(), url: z.string(), headSha: z.string() }),
  tokenVariable: z.string().optional(),
  review: z
    .object({ event: z.string(), body: z.string(), comments: z.array(commentSchema) })
    .optional(),
  bodyOmens: z.array(z.object({ omenId: z.string(), reason: z.string() })).optional(),
  skipped: z.array(z.object({ omenId: z.string(), reviewUrl: z.string().optional() })).optional(),
  warnings: z.array(z.string()),
  followUp: z.string().optional(),
  earlierUrl: z.string().optional(),
});

function summarize(
  result: {
    empty: boolean;
    reason?: string;
    pullRequest: { number: number; headSha: string };
    review?: { comments: { omenId: string; path: string; line: number }[] };
    bodyOmens?: { omenId: string; reason: string }[];
    skipped?: { omenId: string }[];
    warnings: string[];
    followUp?: string;
  },
): string {
  if (result.empty) {
    const lines = [
      `Cerberus preview for pull request #${result.pullRequest.number}: nothing new to post: ${result.reason ?? "the verdict is already on the pull request"}.`,
    ];
    if (result.skipped !== undefined && result.skipped.length > 0) {
      lines.push(`Skipped as already posted: ${result.skipped.map((s) => quote(s.omenId)).join(", ")}.`);
    }
    return lines.join("\n");
  }
  const comments = result.review?.comments ?? [];
  const lines = [
    `Cerberus preview for pull request #${result.pullRequest.number} (HEAD ${quote(result.pullRequest.headSha)}): ${comments.length} inline comment${comments.length === 1 ? "" : "s"}${(result.bodyOmens?.length ?? 0) > 0 ? `, ${result.bodyOmens?.length} in the body` : ""}.`,
  ];
  for (const comment of comments.slice(0, 5)) {
    lines.push(`  ${quote(comment.path)} line ${comment.line} (${quote(comment.omenId)})`);
  }
  if ((result.skipped?.length ?? 0) > 0) {
    lines.push(`Skipped as already posted: ${result.skipped?.map((s) => quote(s.omenId)).join(", ")}.`);
  }
  if (result.warnings.length > 0) {
    lines.push(UNTRUSTED_LABEL);
    for (const warning of result.warnings.slice(0, 3)) lines.push(`  Warning: ${quote(warning, 200)}`);
  }
  if (jsonBytes(result) > RESULT_MAX_BYTES) {
    lines.push("This preview is over the size limit and is shown in parts; the full content is in the structured result.");
  }
  lines.push("Post this review to the pull request?");
  return lines.slice(0, 15).join("\n");
}

export function registerCerberusPreview(server: McpServer, deps: ServerDeps, cerberusSlots: CerberusSlots): void {
  defineTool(
    server,
    {
      name: "cerberus_preview",
      title: "Preview the Cerberus review",
      description:
        "Show what Cerberus would post (a COMMENT review on the pull request), without posting anything. Returns the full request body, the Body Omens, the skipped Omens and a previewId. Reads the pull request through the Write token; writes only the Stored preview under ~/.hades/.",
      input: cerberusPreviewInput,
      output: outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      cancelledMessage: "Cerberus preview was cancelled",
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const redactor = makeSecretRedactor(env);
        const handle = cerberusSlots.acquire(args.judgmentId);
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) handle.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await cerberusPreview(args.judgmentId, {
            ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
            env,
            ...(ctx.deps.cerberusFetch !== undefined ? { fetch: ctx.deps.cerberusFetch } : {}),
            signal: ctx.signal,
          });
          const shaped = redactDeep(result, redactor);
          return { data: shaped, summary: redactDeep(summarize(shaped), redactor) };
        } catch (error) {
          if (error instanceof HadesAbortError || (error instanceof Error && error.name === "AbortError")) {
            log("error", `Cerberus preview cancelled for ${args.judgmentId}`);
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
