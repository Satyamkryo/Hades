import {
  archiveWrite,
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

export const archiveWriteInput = z
  .object({
    repo: z.string().min(1),
    previewId: z.string().regex(/^p-[0-9a-f]{32}$/),
    confirm: z.boolean(),
  })
  .strict();

const outputSchema = z.object({
  written: z.array(z.string()),
  warnings: z.array(z.string()),
});

export function registerArchiveWrite(server: McpServer, deps: ServerDeps, archiveSlots: ArchiveSlots): void {
  defineTool(
    server,
    {
      name: "archive_write",
      title: "Write the Archive",
      description:
        "Write the Archive's Steering file into the repo. Needs the previewId from archive_preview and the user's yes: it rewrites the preview from current data and writes exactly the Stored preview's bytes, or refuses when anything changed. Creates .kiro folders when missing and records hashes under ~/.hades/.",
      input: archiveWriteInput,
      output: outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      cancelledMessage: "Archive write was cancelled",
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const redactor = makeSecretRedactor(env);
        const validated = await validateRepo(args.repo);
        const handle = archiveSlots.acquire(validated.repo);
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) handle.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await archiveWrite(validated.repo, args.previewId, args.confirm, {
            ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
          });
          const shaped = redactDeep(result, redactor);
          const name = validated.repo.split(/[\\/]/).pop() ?? validated.repo;
          const lines = [
            `Archive written for ${name}: ${shaped.written.map((f) => quote(f)).join(", ") || "nothing"}.`,
            ...shaped.warnings.slice(0, 3).map((w) => `Warning: ${quote(w, 200)}`),
          ];
          return { data: shaped, summary: redactDeep(lines.join("\n"), redactor) };
        } catch (error) {
          if (error instanceof HadesAbortError || (error instanceof Error && error.name === "AbortError")) {
            log("error", `Archive write cancelled for ${validated.repo}`);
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
