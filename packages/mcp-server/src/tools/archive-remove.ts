import {
  archiveRemove,
  HadesAbortError,
  makeSecretRedactor,
  validateRepo,
} from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { log } from "../log.js";
import type { ArchiveSlots } from "../repo-slots.js";
import { quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";
import { redactDeep } from "../redact.js";

export const archiveRemoveInput = z
  .object({
    repo: z.string().min(1),
    confirm: z.boolean(),
  })
  .strict();

const outputSchema = z.object({
  removed: z.array(z.string()),
  warnings: z.array(z.string()),
});

export function registerArchiveRemove(server: McpServer, deps: ServerDeps, archiveSlots: ArchiveSlots): void {
  defineTool(
    server,
    {
      name: "archive_remove",
      title: "Remove the Archive",
      description:
        "Remove the Archive's Steering file from the repo. Needs the user's yes: it deletes only files Hades wrote (with their Marker and recorded hash) and only recorded folders that are empty afterwards, or refuses and removes nothing. Clears the Archive record under ~/.hades/.",
      input: archiveRemoveInput,
      output: outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      cancelledMessage: "Archive remove was cancelled",
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const redactor = makeSecretRedactor(env);
        const validated = await validateRepo(args.repo);
        const handle = archiveSlots.acquire(validated.repo);
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) handle.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await archiveRemove(validated.repo, args.confirm, {
            ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
          });
          const shaped = redactDeep(result, redactor);
          const name = validated.repo.split(/[\\/]/).pop() ?? validated.repo;
          const lines = [
            shaped.removed.length === 0
              ? `Archive remove for ${name}: nothing to remove.`
              : `Archive removed for ${name}: ${shaped.removed.map((f) => quote(f)).join(", ")}.`,
            ...shaped.warnings.slice(0, 3).map((w) => `Warning: ${quote(w, 200)}`),
          ];
          return { data: shaped, summary: redactDeep(lines.join("\n"), redactor) };
        } catch (error) {
          if (error instanceof HadesAbortError || (error instanceof Error && error.name === "AbortError")) {
            log("error", `Archive remove cancelled for ${validated.repo}`);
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
