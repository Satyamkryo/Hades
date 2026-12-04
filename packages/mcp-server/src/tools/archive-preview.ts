import {
  archivePreview,
  makeSecretRedactor,
  validateRepo,
} from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RESULT_MAX_BYTES, jsonBytes } from "../budget.js";
import { log } from "../log.js";
import type { ArchiveSlots } from "../repo-slots.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";
import { redactDeep } from "../redact.js";

export const archivePreviewInput = z
  .object({ repo: z.string().min(1) })
  .strict();

const fileSchema = z.object({
  path: z.string(),
  action: z.enum(["create", "update", "unchanged"]),
  content: z.string(),
  editedSinceWrite: z.boolean().optional(),
});

const inputsSchema = z.object({
  underworldReport: z.object({ name: z.string(), date: z.string() }).optional(),
  wardingReport: z.object({ wardId: z.string(), date: z.string() }).optional(),
  verdicts: z.array(z.object({ judgmentId: z.string(), date: z.string() })),
});

const outputSchema = z.object({
  empty: z.boolean(),
  reason: z.string().optional(),
  previewId: z.string().optional(),
  expiresAt: z.string().optional(),
  headSha: z.string().nullable().optional(),
  builtAt: z.string().optional(),
  files: z.array(fileSchema).optional(),
  inputs: inputsSchema.optional(),
  gitNote: z.string().optional(),
  surfaces: z.string().optional(),
  warnings: z.array(z.string()),
});

function summarize(result: { empty: boolean; reason?: string; files?: { path: string; action: string; editedSinceWrite?: boolean }[]; headSha?: string | null; warnings: string[]; gitNote?: string; surfaces?: string }, repo: string): string {
  const name = repo.split(/[\\/]/).pop() ?? repo;
  if (result.empty) {
    const lines = [`No Archive data for ${name}: ${result.reason}`];
    return lines.join("\n");
  }
  const files = result.files ?? [];
  const lines: string[] = [
    `Archive preview for ${name}: ${files.length} file${files.length === 1 ? "" : "s"} (HEAD ${result.headSha ?? "unknown"}).`,
  ];
  for (const file of files) {
    lines.push(`  ${quote(file.path)}: ${file.action}${file.editedSinceWrite === true ? " (edited since Hades last wrote it; writing replaces those changes)" : ""}`);
  }
  if (result.warnings.length > 0) {
    lines.push(UNTRUSTED_LABEL);
    for (const warning of result.warnings.slice(0, 3)) lines.push(`  Warning: ${quote(warning, 200)}`);
  }
  lines.push(`Git: ${quote(result.gitNote ?? "", 200)}`);
  lines.push(`Surfaces: ${quote(result.surfaces ?? "", 200)}`);
  // A Preview over the budget is shown in parts: the summary names the files
  // and points at the structured result, which holds every byte.
  if (jsonBytes(result) > RESULT_MAX_BYTES) {
    lines.push("This preview is over the size limit and is shown in parts; the full content is in the structured result.");
  }
  lines.push("Write these files to the repo?");
  return lines.slice(0, 15).join("\n");
}

export function registerArchivePreview(server: McpServer, deps: ServerDeps, archiveSlots: ArchiveSlots): void {
  defineTool(
    server,
    {
      name: "archive_preview",
      title: "Preview the Archive",
      description:
        "Show what the Archive would write (the Steering file with the Repo's bug history), without changing the Repo. Returns the full new content of each file, its action, and a previewId. Reads git and Hades reports; writes only the Stored preview under ~/.hades/.",
      input: archivePreviewInput,
      output: outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      cancelledMessage: "Archive preview was cancelled",
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const redactor = makeSecretRedactor(env);
        const validated = await validateRepo(args.repo);
        const handle = archiveSlots.acquire(validated.repo);
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) handle.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await archivePreview(validated.repo, {
            ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
          });
          const data = result.empty
            ? { empty: true as const, reason: result.reason, warnings: [] as string[] }
            : result;
          const shaped = redactDeep(data, redactor);
          return { data: shaped, summary: redactDeep(summarize(shaped, validated.repo), redactor) };
        } catch (error) {
          if (error instanceof Error && (error.name === "AbortError" || error.name === "HadesAbortError")) {
            log("error", `Archive preview cancelled for ${validated.repo}`);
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
