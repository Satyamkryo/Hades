import { cerberusPost } from "@hades/cerberus";
import { HadesAbortError, makeSecretRedactor } from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { log } from "../log.js";
import type { CerberusSlots } from "../repo-slots.js";
import { quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";
import { redactDeep } from "../redact.js";

export const cerberusPostInput = z
  .object({
    judgmentId: z.string().regex(/^j-[0-9a-f]{12}-[0-9a-f]{16}$/),
    previewId: z.string().regex(/^p-[0-9a-f]{32}$/),
    confirm: z.boolean(),
  })
  .strict();

const outputSchema = z.object({
  status: z.enum(["posted", "maybe-created", "cancelled"]),
  reviewId: z.number().optional(),
  reviewUrl: z.string().optional(),
  inline: z.number().optional(),
  inBody: z.number().optional(),
  reason: z.string().optional(),
  sent: z.boolean().optional(),
  warnings: z.array(z.string()),
  followUp: z.string().optional(),
});

function summarize(result: {
  status: string;
  reviewId?: number;
  inline?: number;
  inBody?: number;
  reason?: string;
  sent?: boolean;
  warnings: string[];
}): string {
  if (result.status === "posted") {
    const lines = [
      `Cerberus posted review ${result.reviewId ?? "unknown"}: ${result.inline ?? 0} inline, ${result.inBody ?? 0} in the body.`,
      ...result.warnings.slice(0, 3).map((w) => `Warning: ${quote(w, 200)}`),
    ];
    return lines.join("\n");
  }
  if (result.status === "maybe-created") {
    return `The review may have been created; preview again: ${quote(result.reason ?? "", 200)}`;
  }
  return result.sent === true
    ? "Cancelled after the POST was sent; preview again to see if it was created."
    : "Cancelled before the POST was sent; nothing was posted.";
}

export function registerCerberusPost(server: McpServer, deps: ServerDeps, cerberusSlots: CerberusSlots): void {
  defineTool(
    server,
    {
      name: "cerberus_post",
      title: "Post the Cerberus review",
      description:
        "Post a COMMENT review on the pull request recorded by Judgment. Needs the previewId from cerberus_preview and the user's yes: it rebuilds the preview from current data and posts exactly the Stored preview's body with one POST, or refuses when anything changed. Returns the review id and link.",
      input: cerberusPostInput,
      output: outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      cancelledMessage: "Cerberus post was cancelled",
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const redactor = makeSecretRedactor(env);
        const handle = cerberusSlots.acquire(args.judgmentId);
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) handle.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await cerberusPost(args.judgmentId, args.previewId, args.confirm, {
            ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
            env,
            ...(ctx.deps.cerberusFetch !== undefined ? { fetch: ctx.deps.cerberusFetch } : {}),
            signal: ctx.signal,
          });
          const shaped = redactDeep(result, redactor);
          return { data: shaped, summary: redactDeep(summarize(shaped), redactor) };
        } catch (error) {
          if (error instanceof HadesAbortError || (error instanceof Error && error.name === "AbortError")) {
            log("error", `Cerberus post cancelled for ${args.judgmentId}`);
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
