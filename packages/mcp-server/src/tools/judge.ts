import path from "node:path";
import {
  canonicalRoot,
  HadesAbortError,
  HadesConfigError,
  judge,
  makeSecretRedactor,
  validateRepo,
  type JudgeInput,
  type JudgmentPage,
  type LlmClient,
  type TargetInput,
} from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RESULT_MAX_BYTES, shapeJudgmentPage } from "../budget.js";
import type { JudgmentSlots } from "../judgment-slot.js";
import { log } from "../log.js";
import { createJudgmentProgressSink } from "../progress.js";
import type { RunSlot } from "../run-slot.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";

const rev = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => !s.startsWith("-"), "must not start with -")
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "must not contain control characters");

const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("uncommitted") }).strict(),
  z.object({ kind: z.literal("staged") }).strict(),
  z.object({ kind: z.literal("commit"), rev }).strict(),
  z.object({ kind: z.literal("range"), from: rev, to: rev }).strict(),
  z.object({ kind: z.literal("branch"), branch: rev, base: rev.optional() }).strict(),
  z.object({ kind: z.literal("unpushed") }).strict(),
  z.object({ kind: z.literal("pushed"), count: z.number().int().min(1).max(50).optional() }).strict(),
  z
    .object({
      kind: z.literal("pr"),
      number: z.number().int().positive().optional(),
      url: z.string().min(1).max(500).optional(),
    })
    .strict(),
]);

export const judgeInput = z
  .object({
    repo: z.string().min(1),
    target: targetSchema.optional(),
    files: z.array(z.string().min(1).max(500)).min(1).max(300).optional(),
    page: z.number().int().positive().optional(),
    judgmentId: z.string().min(1).max(64).optional(),
  })
  .strict();

const outputSchema = z.object({
  empty: z.boolean(),
  judgmentId: z.string().optional(),
  expiresAt: z.string().optional(),
  target: z.unknown(),
  pr: z.unknown().optional(),
  diffSource: z.string().optional(),
  headLocal: z.boolean().optional(),
  commits: z.array(z.unknown()).optional(),
  commitsMore: z.boolean().optional(),
  page: z.number().optional(),
  pageCount: z.number().optional(),
  index: z.array(z.unknown()).optional(),
  files: z.array(z.unknown()).optional(),
  nextPage: z.unknown().optional(),
  incomplete: z.boolean().optional(),
  warnings: z.array(z.string()),
  untrustedNotice: z.string().optional(),
});

function checkInput(args: z.infer<typeof judgeInput>): void {
  if (args.judgmentId === undefined && args.target === undefined) {
    throw new HadesConfigError("target is required when judgmentId is not given");
  }
  if (args.judgmentId === undefined && args.page !== undefined && args.page > 1) {
    throw new HadesConfigError("later pages need the judgmentId from the first page");
  }
  if (args.target?.kind === "pr") {
    const given = (args.target.number !== undefined ? 1 : 0) + (args.target.url !== undefined ? 1 : 0);
    if (given !== 1) throw new HadesConfigError("a pr target needs exactly one of number and url");
  }
  for (const file of args.files ?? []) {
    if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) {
      throw new HadesConfigError("Invalid file: absolute paths are not allowed");
    }
    if (file.split(/[\\/]/).some((segment) => segment === "..")) {
      throw new HadesConfigError("Invalid file: path escapes the repo");
    }
  }
}

function describeTarget(page: { target: { kind: string; pr?: number; baseSide: string; newSide: string } }): string {
  const t = page.target;
  if (t.kind === "pr" && t.pr !== undefined) return `pull request #${t.pr}`;
  if (t.kind === "uncommitted" || t.kind === "staged") return `${t.kind} changes`;
  return `${t.kind} ${t.baseSide.slice(0, 7)}..${t.newSide.slice(0, 7)}`;
}

function summarize(page: JudgmentPage, repoName: string): string {
  const files = page.index.length;
  const added = page.index.reduce((n, f) => n + f.additions, 0);
  const deleted = page.index.reduce((n, f) => n + f.deletions, 0);
  const lines: string[] = [
    `Judgment of ${describeTarget(page)} in ${repoName}: ${files} files, +${added} -${deleted}.`,
    page.pageCount > 1
      ? `Page ${page.page} of ${page.pageCount}.`
      : "One page.",
  ];
  if (page.nextPage !== null) {
    lines.push(`Next page: call judge with ${JSON.stringify(page.nextPage)}`);
  }
  const haunted = page.index.filter((f) => f.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
  const souls = page.files.flatMap((f) => f.header?.escapedSouls ?? []).slice(0, 3);
  if (haunted.length > 0 || souls.length > 0) {
    lines.push(UNTRUSTED_LABEL);
    for (const f of haunted) lines.push(`  haunted ${quote(f.path)} (score ${f.score})`);
    for (const s of souls) lines.push(`  Escaped soul ${s.sha.slice(0, 7)} ${quote(s.subject)}`);
  }
  for (const warning of page.warnings.slice(0, 3)) lines.push(`Warning: ${quote(warning, 200)}`);
  if (page.incomplete) lines.push("The Judgment is incomplete; see the warnings.");
  lines.push(
    page.nextPage !== null
      ? `Next: read every page, reason over the brief, then call submit_omens with judgmentId ${page.judgmentId}.`
      : `Next: reason over the brief, then call submit_omens with judgmentId ${page.judgmentId}.`,
  );
  return lines.length > 15 ? [...lines.slice(0, 14), `…and ${lines.length - 14} more (see structured result)`].join("\n") : lines.join("\n");
}

export function registerJudge(server: McpServer, deps: ServerDeps, judgmentSlots: JudgmentSlots, summoningSlot: RunSlot): void {
  defineTool(
    server,
    {
      name: "judge",
      title: "Judge a change",
      description:
        "Review a change (Judgment): read the diff of a Target (uncommitted, staged, commit, range, branch, unpushed, pushed or a GitHub pull request) with haunted scores, Escaped souls, related tests and history context, in pages. Reads git and, for pull requests and history, the Repo's git host; writes the Stored brief and the history cache under ~/.hades/; never changes the Repo. Read every page with the judgmentId, then call submit_omens.",
      input: judgeInput,
      output: outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
      cancelledMessage: "Judgment was cancelled",
      run: async (args, ctx) => {
        checkInput(args);
        const env = ctx.deps.env ?? process.env;
        const input: JudgeInput = {
          ...(args.target !== undefined ? { target: args.target as TargetInput } : {}),
          ...(args.files !== undefined ? { files: args.files } : {}),
          ...(args.page !== undefined ? { page: args.page } : {}),
          ...(args.judgmentId !== undefined ? { judgmentId: args.judgmentId } : {}),
        };
        const engineDeps = {
          env,
          maxPageBytes: RESULT_MAX_BYTES,
          ...(ctx.deps.hadesHome !== undefined ? { hadesHome: ctx.deps.hadesHome } : {}),
          ...(ctx.deps.host !== undefined ? { host: ctx.deps.host } : {}),
          ...(ctx.deps.llm !== undefined ? { llm: ctx.deps.llm as LlmClient | null } : {}),
        };

        const render = (result: Awaited<ReturnType<typeof judge>>, repo: string) => {
          const name = repo.split(/[\\/]/).pop() ?? repo;
          if (result.empty) {
            const data = { empty: true as const, target: result.target, warnings: result.warnings };
            const lines = [`Nothing to judge for ${describeTarget({ target: result.target })} in ${name}: no changes.`];
            for (const warning of result.warnings.slice(0, 5)) lines.push(`Warning: ${quote(warning, 200)}`);
            return { data, summary: lines.join("\n") };
          }
          const shaped = shapeJudgmentPage(result, makeSecretRedactor(env));
          return { data: shaped, summary: summarize(shaped, name) };
        };

        // A later page reads the Stored brief only: no slot, no git, no host, no LLM.
        if (args.judgmentId !== undefined) {
          return render(await judge(args.repo, input, { ...engineDeps, signal: ctx.signal }), args.repo);
        }

        const validated = await validateRepo(args.repo);
        const handle = judgmentSlots.acquire(validated.repo);
        // An MCP cancel aborts the request signal; the slot frees after the engine settles.
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) handle.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          let summoningRunning = false;
          if (summoningSlot.current !== undefined) {
            try {
              summoningRunning = canonicalRoot(summoningSlot.current.repo) === canonicalRoot(validated.repo);
            } catch {
              summoningRunning = false;
            }
          }
          const result = await judge(validated.repo, input, {
            ...engineDeps,
            signal: handle.signal,
            onProgress: createJudgmentProgressSink(ctx),
            summoningRunning,
          });
          return render(result, validated.repo);
        } catch (error) {
          if (error instanceof HadesAbortError || (error instanceof Error && error.name === "AbortError")) {
            log("error", `judge cancelled for ${validated.repo}`);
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
