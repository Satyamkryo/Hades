import {
  HadesAbortError,
  makeSecretRedactor,
  validateRepo,
  ward,
  wardNeedsScan,
  type WardPage,
} from "@hades/engine";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RESULT_MAX_BYTES, jsonBytes, shapeWardPage } from "../budget.js";
import { log } from "../log.js";
import { createWardProgressSink } from "../progress.js";
import type { WardingSlots } from "../repo-slots.js";
import { UNTRUSTED_LABEL, quote } from "../summary/untrusted.js";
import { defineTool, type ServerDeps } from "../tool-kit.js";

export const wardInput = z
  .object({
    repo: z.string().min(1),
    judgmentId: z.string().min(1).max(100).optional(),
    scanners: z
      .array(z.enum(["opengrep", "gitleaks", "osv"]))
      .min(1)
      .max(3)
      .refine((list) => new Set(list).size === list.length, "scanners must be distinct")
      .optional(),
    page: z.number().int().positive().optional(),
    wardId: z.string().min(1).max(100).optional(),
    timeoutSeconds: z.number().int().min(30).max(1800).optional(),
  })
  .strict();

const scannerRunSchema = z.object({
  scanner: z.string(),
  status: z.string(),
  version: z.string().optional(),
  durationMs: z.number(),
  findings: z.number(),
  message: z.string().optional(),
  installHint: z.string().optional(),
  osvMode: z.string().optional(),
  source: z.string().optional(),
  downloaded: z.boolean().optional(),
  pathTooOld: z.string().optional(),
  download: z
    .object({ version: z.string(), bytes: z.number(), total: z.number(), byOtherProcess: z.boolean() })
    .optional(),
});

const findingSchema = z.object({
  id: z.string(),
  scanner: z.string(),
  ruleId: z.string(),
  severity: z.string().nullable(),
  file: z.string(),
  lines: z.tuple([z.number(), z.number()]).nullable(),
  message: z.string(),
  snippet: z.string().optional(),
  cwe: z.array(z.string()).optional(),
  package: z.object({ name: z.string(), ecosystem: z.string(), version: z.string() }).optional(),
  advisories: z.array(z.string()).optional(),
  fixedVersions: z.array(z.string()).optional(),
  secretFile: z.literal(true).optional(),
  inDiff: z.boolean().optional(),
});

export const wardPageSchema = z.object({
  mode: z.string(),
  judgmentId: z.string().optional(),
  wardId: z.string().nullable().optional(),
  target: z.unknown().optional(),
  head: z.string().nullable().optional(),
  storedAt: z.string(),
  fromStore: z.boolean(),
  osvMode: z.string(),
  scanners: z.array(scannerRunSchema),
  counts: z.unknown(),
  configFilesIgnored: z.unknown(),
  totals: z.unknown(),
  page: z.number(),
  pageCount: z.number(),
  findings: z.array(findingSchema),
  nextPage: z.unknown().nullable(),
  warnings: z.array(z.string()),
  incomplete: z.boolean(),
  pending: z.array(z.string()),
  findingsAdded: z.number().optional(),
  retry: z.unknown().optional(),
  layoutVersion: z.number(),
  untrustedNotice: z.string(),
});

const DISPLAY: Record<string, string> = { gitleaks: "gitleaks", opengrep: "Opengrep", osv: "OSV-Scanner" };

function mb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function findingRef(f: WardPage["findings"][number]): string {
  const lines = f.lines === null ? "" : f.lines[0] === f.lines[1] ? `:${f.lines[0]}` : `:${f.lines[0]}-${f.lines[1]}`;
  return `  ${f.id} ${f.scanner} ${f.ruleId} ${f.file}${lines} ${quote(f.message, 100)}`;
}

function targetText(page: WardPage): string {
  const target = page.target as { kind?: string; pr?: number; baseSide?: string; newSide?: string } | undefined;
  if (page.mode === "repo") return "the whole repo";
  if (target?.kind === "pr" && target.pr !== undefined) return `pull request #${target.pr}`;
  if (target?.kind === "uncommitted" || target?.kind === "staged") return `${target.kind} changes`;
  if (target?.baseSide !== undefined && target?.newSide !== undefined) {
    return `${target.kind} ${target.baseSide.slice(0, 7)}..${target.newSide.slice(0, 7)}`;
  }
  return page.judgmentId !== undefined ? `Judgment ${page.judgmentId}` : "the Judgment";
}

function summarize(page: WardPage, repo: string): string {
  const name = repo.split(/[\\/]/).pop() ?? repo;
  const lines: string[] = [
    `Warding of ${targetText(page)} in ${name}, page ${page.page} of ${page.pageCount}.`,
  ];
  for (const run of page.scanners) {
    const display = DISPLAY[run.scanner] ?? run.scanner;
    const version = run.version !== undefined ? ` ${run.version}` : "";
    const downloaded = run.source === "managed" && run.downloaded === true ? " (downloaded by Hades)" : "";
    const count = run.status === "ran" ? `, ${run.findings} finding${run.findings === 1 ? "" : "s"}` : "";
    let extra = "";
    if (run.status === "downloading" && run.download !== undefined) {
      extra = `: downloading (${mb(run.download.bytes)} of ${mb(run.download.total)})`;
    } else if (run.message !== undefined) {
      extra = ` (${quote(run.message, 100)})`;
    }
    lines.push(`${display}${version}${downloaded}: ${run.status}${count}${extra}`);
  }
  const counts = page.counts;
  const skipped = Object.entries(counts.skipped ?? {})
    .map(([reason, n]) => `${n} ${reason}`)
    .join(", ");
  lines.push(
    `Scanned ${counts.filesScanned} files${skipped !== "" ? `; skipped ${skipped}` : ""}.`,
  );
  const ignored = page.configFilesIgnored;
  if (ignored.paths.length > 0) {
    const more = ignored.more > 0 ? ` and ${ignored.more} more` : "";
    lines.push(`Repo scanner config not used: ${ignored.paths.join(", ")}${more}.`);
  }
  const shown = page.findings.slice(0, 5);
  if (shown.length > 0) {
    lines.push(UNTRUSTED_LABEL);
    for (const f of shown) lines.push(findingRef(f));
    if (page.findings.length > shown.length) lines.push(`…and ${page.findings.length - shown.length} more (see structured result)`);
  }
  for (const warning of page.warnings.slice(0, 3)) lines.push(`Warning: ${quote(warning, 200)}`);
  if (page.retry !== undefined) {
    const names = page.pending.map((s) => DISPLAY[s] ?? s).join(", ");
    lines.push(`Next: read every page, then call ward again in about a minute with the same input to add ${names}'s findings.`);
  } else if (page.nextPage !== null) {
    lines.push(`Next: read page ${page.page + 1} with ${JSON.stringify(page.nextPage)}, then cite findings in submit_omens as { kind: "finding", id }.`);
  } else {
    lines.push("Next: cite findings in submit_omens as { kind: \"finding\", id }.");
  }
  return lines.length > 15 ? [...lines.slice(0, 14), `…and ${lines.length - 14} more (see structured result)`].join("\n") : lines.join("\n");
}

export function registerWard(server: McpServer, deps: ServerDeps, wardingSlots: WardingSlots): void {
  defineTool(
    server,
    {
      name: "ward",
      title: "Scan code with security scanners",
      description:
        "Scan code with security scanners (Opengrep with Hades's own rules, gitleaks, OSV-Scanner). Hades uses the copy installed on this machine. Automatic downloads are off unless HADES_AUTO_INSTALL=1 is set; with it, a missing scanner is downloaded once from its official GitHub release into ~/.hades/external-tools/ and checked against a pinned SHA-256. Without it, a missing scanner is reported as notInstalled with an install hint. If a download is still running, that scanner shows as downloading; call ward again in about a minute with the same input. With a judgmentId it scans that Judgment's changed files and adds the findings to it, so Omens can cite them; without one it scans the files tracked at HEAD and saves a report under ~/.hades/. Scanners run on a temporary copy of the files, never in the repo. OSV-Scanner sends package names and versions (never code) to osv.dev; on a private repo that includes the names of private or internal packages. Set HADES_OSV_MODE=off to turn that off, or offline to use a local database. Nothing is fixed or changed; suggested fixes are only shown.",
      input: wardInput,
      output: wardPageSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      cancelledMessage: "Warding was cancelled",
      run: async (args, ctx) => {
        const env = ctx.deps.env ?? process.env;
        const hadesHome = ctx.deps.hadesHome;
        const needsScan = await wardNeedsScan(
          args.repo,
          {
            ...(args.judgmentId !== undefined ? { judgmentId: args.judgmentId } : {}),
            ...(args.wardId !== undefined ? { wardId: args.wardId } : {}),
            ...(args.page !== undefined ? { page: args.page } : {}),
          },
          { ...(hadesHome !== undefined ? { hadesHome } : {}) },
        );
        const engineDeps = {
          env,
          ...(hadesHome !== undefined ? { hadesHome } : {}),
          ...(ctx.deps.ward !== undefined ? ctx.deps.ward : {}),
          onProgress: createWardProgressSink(ctx),
        };

        const render = (result: WardPage, repo: string): { data: z.infer<typeof wardPageSchema>; summary: string } => {
          const shaped = shapeWardPage(result, makeSecretRedactor(env));
          if (jsonBytes(shaped) > RESULT_MAX_BYTES) {
            throw new Error("the Warding page is still over the result size limit");
          }
          return { data: shaped, summary: summarize(shaped, repo) };
        };

        // A stored-page read takes no slot.
        if (!needsScan) {
          return render(
            await ward(args.repo, {
              ...(args.judgmentId !== undefined ? { judgmentId: args.judgmentId } : {}),
              ...(args.wardId !== undefined ? { wardId: args.wardId } : {}),
              ...(args.page !== undefined ? { page: args.page } : {}),
              ...(args.scanners !== undefined ? { scanners: args.scanners } : {}),
              ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
            }, { ...engineDeps, signal: ctx.signal }),
            args.repo,
          );
        }

        const validated = await validateRepo(args.repo);
        const handle = wardingSlots.acquire(validated.repo);
        // An MCP cancel aborts the slot signal, so the engine stops, removes
        // the snapshot and stores nothing; release runs after it settles.
        const onAbort = (): void => handle.abort();
        if (ctx.signal.aborted) handle.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await ward(
            validated.repo,
            {
              ...(args.judgmentId !== undefined ? { judgmentId: args.judgmentId } : {}),
              ...(args.wardId !== undefined ? { wardId: args.wardId } : {}),
              ...(args.page !== undefined ? { page: args.page } : {}),
              ...(args.scanners !== undefined ? { scanners: args.scanners } : {}),
              ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
            },
            { ...engineDeps, signal: handle.signal },
          );
          return render(result, validated.repo);
        } catch (error) {
          if (error instanceof HadesAbortError || (error instanceof Error && error.name === "AbortError")) {
            log("error", `Warding cancelled for ${validated.repo}`);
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
