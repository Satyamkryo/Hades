import { HadesAbortError, HadesConfigError } from "../errors.js";
import { defaultHadesHome } from "../home/layout.js";
import { canonicalRoot } from "../cache/repo-id.js";
import { validateRepo } from "../repo/validate.js";
import { readBrief } from "../review/brief-store.js";
import { makeSecretRedactor } from "../secrets/redact.js";
import { osvModeFromEnv } from "../runners/osv.js";
import { buildFindings } from "./finding.js";
import { isInDiff } from "./in-diff.js";
import {
  UNTRUSTED_NOTICE,
  capWarnings,
  computeLayoutFor,
  nextPageRef,
  orderForPages,
} from "./layout.js";
import {
  buildCommitPlan,
  buildStagedPlan,
  buildUncommittedPlan,
  buildWholeRepoPlan,
  CONFIG_FILES_NOTE,
  type ScanPlan,
} from "./plan.js";
import { createSnapshot, removeSnapshot, writeSnapshotFile, type ScanSnapshot } from "./snapshot.js";
import { readWarding as readWardingStore } from "./report-store.js";
import { checkChangedSinceJudge } from "./changed.js";
import { checkSecretFiles, type EligibleSecretFile } from "./secret-files.js";
import { appendWard, storeWard } from "./brief-ward.js";
import { saveWarding } from "./report-store.js";
import { runScanners } from "./run.js";
import type { ScanCounts, SkipReason, WardDeps, WardInput, WardPage } from "./types.js";
import type { ScannerName, ScannerRun } from "../runners/types.js";
import type { Finding } from "./finding.js";

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HadesAbortError();
}

function mergeSkipped(into: Partial<Record<SkipReason, number>>, from: Partial<Record<SkipReason, number>>): void {
  for (const [k, v] of Object.entries(from)) {
    const key = k as SkipReason;
    into[key] = (into[key] ?? 0) + (v ?? 0);
  }
}

function totalsOf(findings: Finding[]): WardPage["totals"] {
  const byScanner = { gitleaks: 0, opengrep: 0, osv: 0 } as Record<ScannerName, number>;
  const bySeverity = {
    gitleaks: {},
    opengrep: {},
    osv: {},
  } as Record<ScannerName, Record<string, number>>;
  for (const f of findings) {
    byScanner[f.scanner] += 1;
    const key = f.severity ?? "null";
    bySeverity[f.scanner][key] = (bySeverity[f.scanner][key] ?? 0) + 1;
  }
  return { byScanner, bySeverity };
}

function renderStoredPage(opts: {
  mode: "judgment" | "repo";
  judgmentId?: string;
  wardId?: string | null;
  target?: WardPage["target"];
  head: string | null;
  storedAt: string;
  fromStore: boolean;
  osvMode: WardPage["osvMode"];
  scanners: ScannerRun[];
  counts: ScanCounts;
  configFilesIgnored: { paths: string[]; more: number };
  allFindings: Finding[];
  layout: { from: number; to: number }[];
  warnings: string[];
  incomplete: boolean;
  pending: ScannerName[];
  layoutVersion: number;
  page: number;
  via: "ward" | "ward_report";
  repo: string;
  findingsAdded?: number;
  /** Scanners/timeout of the fresh scan, so a repo retry can rescan without a wardId. */
  retryScanners?: ScannerName[];
  retryTimeoutSeconds?: number;
}): WardPage {
  const ordered = orderForPages(opts.allFindings, opts.mode);
  // `layout` holds index ranges over the page-ordered list.
  const pageCount = Math.max(1, opts.layout.length === 0 ? 1 : opts.layout.length);
  const range = opts.layout[opts.page - 1];
  const slice = range ? ordered.slice(range.from, range.to) : opts.page === 1 ? [] : [];
  // When there are no findings the stored layout is empty; page 1 holds [].
  const findings = opts.allFindings.length === 0 ? [] : slice;
  const id = opts.mode === "judgment" ? opts.judgmentId : (opts.wardId ?? undefined);
  // A saved whole-repo report can never gain scanners: a repo retry always
  // rescans WITHOUT a wardId, repeating the same scanners and timeout.
  const retryInput: Record<string, unknown> =
    opts.mode === "judgment" && opts.judgmentId !== undefined
      ? { repo: opts.repo, judgmentId: opts.judgmentId }
      : opts.mode === "repo"
        ? {
            repo: opts.repo,
            ...(opts.retryScanners !== undefined ? { scanners: opts.retryScanners } : {}),
            ...(opts.retryTimeoutSeconds !== undefined ? { timeoutSeconds: opts.retryTimeoutSeconds } : {}),
          }
        : { repo: opts.repo };
  return {
    mode: opts.mode,
    ...(opts.judgmentId !== undefined ? { judgmentId: opts.judgmentId } : {}),
    ...(opts.mode === "repo" ? { wardId: opts.wardId ?? null } : {}),
    ...(opts.target !== undefined ? { target: opts.target } : {}),
    head: opts.head,
    storedAt: opts.storedAt,
    fromStore: opts.fromStore,
    osvMode: opts.osvMode,
    scanners: opts.scanners,
    counts: opts.counts,
    configFilesIgnored: { ...opts.configFilesIgnored, note: CONFIG_FILES_NOTE },
    totals: totalsOf(opts.allFindings),
    page: opts.page,
    pageCount,
    findings,
    nextPage: nextPageRef(opts.mode, opts.via, opts.repo, id, opts.page, pageCount),
    warnings: capWarnings(opts.warnings),
    incomplete: opts.incomplete,
    pending: opts.pending,
    ...(opts.findingsAdded !== undefined ? { findingsAdded: opts.findingsAdded } : {}),
    ...(opts.pending.length > 0 ? { retry: { tool: "ward" as const, input: retryInput, afterSeconds: 60 } } : {}),
    layoutVersion: opts.layoutVersion,
    untrustedNotice: UNTRUSTED_NOTICE,
  };
}

/** Cheap check the MCP tool uses to decide whether a call will scan (takes the slot) or read. */
export async function wardNeedsScan(
  repo: string,
  input: WardInput,
  deps: { hadesHome?: string; now?: () => number } = {},
): Promise<boolean> {
  if (input.wardId !== undefined) return false;
  if (input.judgmentId === undefined) return true;
  const hadesHome = deps.hadesHome ?? defaultHadesHome();
  const now = (deps.now ?? Date.now)();
  let root: string;
  try {
    root = canonicalRoot(repo);
  } catch {
    return true;
  }
  const lookup = await readBrief(hadesHome, root, input.judgmentId, now);
  if (lookup.status !== "found") return true;
  const ward = lookup.brief.ward;
  if (ward === undefined) return true;
  if ((ward.pending ?? []).length > 0 && (input.page === undefined || input.page === 1)) return true;
  return false;
}

function validateInput(input: WardInput): { page: number } {
  if (input.judgmentId !== undefined && input.wardId !== undefined) {
    throw new HadesConfigError("ward takes either judgmentId or wardId, not both");
  }
  const page = input.page ?? 1;
  if (!Number.isInteger(page) || page < 1) {
    throw new HadesConfigError("page must be a positive integer");
  }
  if (page > 1 && input.judgmentId === undefined && input.wardId === undefined) {
    throw new HadesConfigError("later pages need the wardId from page 1");
  }
  if (input.scanners !== undefined) {
    if (input.scanners.length === 0) throw new HadesConfigError("scanners must list from 1 to 3 scanners");
    const seen = new Set(input.scanners);
    if (seen.size !== input.scanners.length) throw new HadesConfigError("scanners must be distinct");
    for (const s of input.scanners) {
      if (s !== "opengrep" && s !== "gitleaks" && s !== "osv") {
        throw new HadesConfigError("scanners must be opengrep, gitleaks or osv");
      }
    }
  }
  if (input.timeoutSeconds !== undefined) {
    if (!Number.isInteger(input.timeoutSeconds) || input.timeoutSeconds < 30 || input.timeoutSeconds > 1800) {
      throw new HadesConfigError("timeoutSeconds must be an integer from 30 to 1800");
    }
  }
  if (input.judgmentId !== undefined && typeof input.judgmentId !== "string") {
    throw new HadesConfigError("This Judgment is unknown or expired; call judge again without judgmentId");
  }
  if (input.wardId !== undefined && typeof input.wardId !== "string") {
    throw new HadesConfigError("This Warding is unknown; call ward again");
  }
  return { page };
}

/**
 * Run a Warding: on a Judgment (`judgmentId`) or whole-repo (no ids), or read
 * a stored page (`judgmentId` + `page`, or `wardId` + `page`). Scanning calls
 * run the Scanners on a Scan snapshot and store the Findings; stored reads do
 * no git (beyond validation) and no Scanner work.
 */
export async function ward(repo: string, input: WardInput, deps: WardDeps = {}): Promise<WardPage> {
  const { page } = validateInput(input);
  const hadesHome = deps.hadesHome ?? defaultHadesHome();
  const env = deps.env ?? process.env;
  const nowFn = deps.now ?? Date.now;
  const redactor = makeSecretRedactor(env);
  const signal = deps.signal;

  const validated = await validateRepo(repo);
  const root = validated.repo;
  const head = validated.baseSha ?? null;
  throwIfAborted(signal);

  // Stored whole-repo page by wardId: no Scanner, no extra git.
  if (input.wardId !== undefined) {
    const found = await readWardingStore(hadesHome, root, input.wardId);
    if (found.status !== "found") throw new HadesConfigError("This Warding is unknown; call ward again");
    const report = found.report;
    if (page > Math.max(1, report.layout.length === 0 ? 1 : report.layout.length)) {
      throw new HadesConfigError(`page ${page} is past page ${report.layout.length === 0 ? 1 : report.layout.length}`);
    }
    return renderStoredPage({
      mode: "repo",
      wardId: report.wardId,
      head: report.head,
      storedAt: report.createdAt,
      fromStore: true,
      osvMode: report.osvMode,
      scanners: report.scanners,
      counts: report.counts,
      configFilesIgnored: report.configFilesIgnored,
      allFindings: report.findings as Finding[],
      layout: report.layout,
      warnings: report.warnings,
      incomplete: report.incomplete,
      pending: report.pending,
      layoutVersion: report.layoutVersion,
      page,
      via: "ward",
      repo: root,
    });
  }

  // Judgment mode.
  if (input.judgmentId !== undefined) {
    const lookup = await readBrief(hadesHome, root, input.judgmentId, nowFn());
    if (lookup.status !== "found") {
      throw new HadesConfigError("This Judgment is unknown or expired; call judge again without judgmentId");
    }
    const brief = lookup.brief;
    if (brief.repo !== root && canonicalRoot(brief.repo) !== root) {
      throw new HadesConfigError("This Judgment is unknown or expired; call judge again without judgmentId");
    }
    // Stored findings: later pages and re-reads run no Scanner and no git.
    if (brief.ward !== undefined && (brief.ward.pending ?? []).length === 0) {
      const stored = brief.ward;
      const pageCount = Math.max(1, stored.layout.length === 0 ? 1 : stored.layout.length);
      if (page > pageCount) throw new HadesConfigError(`page ${page} is past page ${pageCount}`);
      const warnings = [...stored.warnings];
      if (input.scanners !== undefined || input.timeoutSeconds !== undefined) {
        warnings.push("scanners and timeoutSeconds were not used: showing stored Findings");
      }
      return renderStoredPage({
        mode: "judgment",
        judgmentId: brief.judgmentId,
        target: brief.target,
        head,
        storedAt: stored.wardedAt,
        fromStore: true,
        osvMode: stored.osvMode,
        scanners: stored.scanners,
        counts: stored.counts,
        configFilesIgnored: stored.configFilesIgnored,
        allFindings: stored.findings as Finding[],
        layout: stored.layout,
        warnings,
        incomplete: stored.incomplete,
        pending: stored.pending ?? [],
        layoutVersion: stored.layoutVersion,
        page,
        via: "ward",
        repo: root,
      });
    }
    if (brief.ward !== undefined && (brief.ward.pending ?? []).length > 0 && page > 1) {
      const stored = brief.ward;
      const pageCount = Math.max(1, stored.layout.length === 0 ? 1 : stored.layout.length);
      if (page > pageCount) throw new HadesConfigError(`page ${page} is past page ${pageCount}`);
      return renderStoredPage({
        mode: "judgment",
        judgmentId: brief.judgmentId,
        target: brief.target,
        head,
        storedAt: stored.wardedAt,
        fromStore: true,
        osvMode: stored.osvMode,
        scanners: stored.scanners,
        counts: stored.counts,
        configFilesIgnored: stored.configFilesIgnored,
        allFindings: stored.findings as Finding[],
        layout: stored.layout,
        warnings: stored.warnings,
        incomplete: stored.incomplete,
        pending: stored.pending ?? [],
        layoutVersion: stored.layoutVersion,
        page,
        via: "ward",
        repo: root,
      });
    }

    // Adding pending Scanners: the stored section names Scanners that were
    // still downloading. Rebuild the plan and snapshot exactly as the first
    // call did, run only those Scanners, and append their Findings with new
    // ids after the stored ones.
    const adding = brief.ward !== undefined && (brief.ward.pending ?? []).length > 0;
    const rerun = (brief.ward?.pending ?? []).filter(
      (s) => input.scanners === undefined || input.scanners.includes(s),
    );
    const requested = adding ? rerun : input.scanners;

    // Scanning call on a Judgment.
    const kind = brief.target.kind;
    if (kind === "pr" && brief.headLocal === false) {
      const osvMode = osvModeFromEnv(env) === "invalid" ? "online" : (osvModeFromEnv(env) as "online" | "offline" | "off");
      const runs: ScannerRun[] = (["gitleaks", "opengrep", "osv"] as ScannerName[])
        .filter((s) => input.scanners === undefined || input.scanners.includes(s))
        .map((s) => ({ scanner: s, status: "nothingToScan" as const, durationMs: 0, findings: 0 }));
      for (const s of (["gitleaks", "opengrep", "osv"] as ScannerName[])) {
        if (!runs.some((r) => r.scanner === s)) runs.push({ scanner: s, status: "notRequested", durationMs: 0, findings: 0 });
      }
      const ordered: ScannerRun[] = ["gitleaks", "opengrep", "osv"].map((s) => runs.find((r) => r.scanner === s)!);
      const counts: ScanCounts = { filesScanned: 0, bytesScanned: 0, secretFilesInPlace: 0, skipped: {} };
      const storedAt = new Date(nowFn()).toISOString();
      const section = {
        wardedAt: storedAt,
        osvMode,
        scanners: ordered,
        counts,
        configFilesIgnored: { paths: [], more: 0 },
        findings: [] as Finding[],
        layout: [] as { from: number; to: number }[],
        warnings: ["the pull request head is not local; fetch it and call judge again for a new Judgment to scan"],
        incomplete: false,
        pending: [] as ScannerName[],
        layoutVersion: 1,
      };
      const stored = await storeWard(hadesHome, brief, section, { ...(signal ? { signal } : {}) });
      void stored;
      const lookup2 = await readBrief(hadesHome, root, brief.judgmentId, nowFn());
      const ward2 = (lookup2.status === "found" ? lookup2.brief.ward : undefined) ?? section;
      return renderStoredPage({
        mode: "judgment",
        judgmentId: brief.judgmentId,
        target: brief.target,
        head,
        storedAt: ward2.wardedAt,
        fromStore: false,
        osvMode: ward2.osvMode,
        scanners: ward2.scanners,
        counts: ward2.counts,
        configFilesIgnored: ward2.configFilesIgnored,
        allFindings: [],
        layout: [],
        warnings: ward2.warnings,
        incomplete: false,
        pending: [],
        layoutVersion: 1,
        page: 1,
        via: "ward",
        repo: root,
      });
    }

    let plan: ScanPlan;
    if (kind === "uncommitted") {
      plan = await buildUncommittedPlan(root, brief.files, brief.input.files, signal);
    } else if (kind === "staged") {
      plan = await buildStagedPlan(root, brief.files, brief.input.files, signal);
    } else {
      plan = await buildCommitPlan(root, brief.target.newSide, brief.files, brief.input.files, signal);
    }
    throwIfAborted(signal);

    let snap: ScanSnapshot | undefined;
    try {
      snap = await createSnapshot();
      if (!snap) throw new HadesConfigError("could not create the Scan snapshot");
      const skipped: Partial<Record<SkipReason, number>> = {};
      mergeSkipped(skipped, plan.skipped);
      let filesScanned = 0;
      let bytesScanned = 0;
      const keptEntries = plan.entries;
      // Changed-since-judge for uncommitted and staged.
      let scannable = keptEntries;
      const extraWarnings: string[] = [...plan.warnings];
      if (kind === "uncommitted" || kind === "staged") {
        const changed = checkChangedSinceJudge(
          keptEntries.map((e) => ({ path: e.path, content: e.content! })),
          brief.files as unknown as Parameters<typeof checkChangedSinceJudge>[1],
          redactor,
          signal,
        );
        mergeSkipped(skipped, changed.skipped);
        extraWarnings.push(...changed.warnings);
        const keptPaths = new Set(changed.kept.map((k) => k.path));
        scannable = keptEntries.filter((e) => keptPaths.has(e.path));
      }
      for (const entry of scannable) {
        throwIfAborted(signal);
        if (!entry.content) continue;
        const written = await writeSnapshotFile(snap, entry.path, entry.content);
        if (!written.ok) {
          skipped[written.reason] = (skipped[written.reason] ?? 0) + 1;
          continue;
        }
        filesScanned += 1;
        bytesScanned += entry.content.length;
      }
      deps.onProgress?.({ kind: "snapshot", files: filesScanned });

      const secretCheck = await checkSecretFiles(root, plan.secretFiles, {
        uncommitted: kind === "uncommitted",
        ...(signal ? { signal } : {}),
      });
      mergeSkipped(skipped, secretCheck.skipped);
      extraWarnings.push(...secretCheck.warnings);

      const osvRaw = osvModeFromEnv(env);
      const osvMode = osvRaw === "invalid" ? "online" : (osvRaw as "online" | "offline" | "off");
      const scanPlan: ScanPlan = { ...plan, entries: scannable };
      const {
        runs,
        findings: raw,
        warnings: runWarnings,
        pending: runPending,
      } = await runScanners(scanPlan, snap, {
        requested,
        timeoutSeconds: input.timeoutSeconds,
        ...(osvRaw !== "invalid" ? { osvMode } : {}),
        repoRoot: root,
        hadesHome,
        ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
        ...(deps.downloadWaitMs !== undefined ? { downloadWaitMs: deps.downloadWaitMs } : {}),
        ...(deps.manifests !== undefined ? { manifests: deps.manifests } : {}),
        ...(signal ? { signal } : {}),
        ...(deps.exec ? { exec: deps.exec } : {}),
        ...(deps.detect ? { detect: deps.detect } : {}),
        ...(deps.resolve ? { resolve: deps.resolve } : {}),
        ...(env ? { env } : {}),
        ...(deps.rulePackDir ? { rulePackDir: deps.rulePackDir } : {}),
        ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
        redactor,
        eligibleSecretFiles: secretCheck.eligible,
      });

      const secretMap = new Map(secretCheck.eligible.map((s) => [s.abs, s.path]));
      const planPaths = new Set([...scannable.map((e) => e.path), ...secretCheck.eligible.map((s) => s.path)]);
      const built = buildFindings(raw, { srcDir: snap.src, secretFiles: secretMap, planPaths, redactor });
      const withDiff = built.findings.map((f) => ({
        ...f,
        inDiff: isInDiff(f, brief.files as unknown as Parameters<typeof isInDiff>[1]),
      }));
      const counts: ScanCounts = {
        filesScanned,
        bytesScanned,
        secretFilesInPlace: secretCheck.eligible.length,
        skipped,
      };
      deps.onProgress?.({ kind: "store" });
      if (adding) {
        const { added } = await appendWard(
          hadesHome,
          brief,
          {
            runs,
            findings: withDiff,
            counts,
            warnings: [...extraWarnings, ...runWarnings, ...built.warnings],
            incomplete: plan.incomplete || built.incomplete,
          },
          { ...(signal ? { signal } : {}) },
        );
        const reread = await readBrief(hadesHome, root, brief.judgmentId, nowFn());
        const storedSection = reread.status === "found" ? reread.brief.ward : undefined;
        if (storedSection === undefined) {
          throw new HadesConfigError("This Judgment is unknown or expired; call judge again without judgmentId");
        }
        const note = `${added} finding${added === 1 ? " was" : "s were"} added; pages changed, read every page again`;
        return renderStoredPage({
          mode: "judgment",
          judgmentId: brief.judgmentId,
          target: brief.target,
          head,
          storedAt: storedSection.wardedAt,
          fromStore: false,
          osvMode: storedSection.osvMode,
          scanners: storedSection.scanners,
          counts: storedSection.counts,
          configFilesIgnored: storedSection.configFilesIgnored,
          allFindings: storedSection.findings as Finding[],
          layout: storedSection.layout,
          warnings: [...storedSection.warnings, note],
          incomplete: storedSection.incomplete,
          pending: storedSection.pending ?? [],
          findingsAdded: added,
          layoutVersion: storedSection.layoutVersion,
          page: 1,
          via: "ward",
          repo: root,
        });
      }
      const layout = computeLayoutFor(withDiff, "judgment");
      const section = {
        wardedAt: new Date(nowFn()).toISOString(),
        osvMode,
        scanners: runs,
        counts,
        configFilesIgnored: plan.configFilesIgnored,
        findings: withDiff,
        layout,
        warnings: [...extraWarnings, ...runWarnings, ...built.warnings],
        incomplete: plan.incomplete || built.incomplete,
        pending: runPending,
        layoutVersion: 1,
      };
      await storeWard(hadesHome, brief, section, { ...(signal ? { signal } : {}) });
      const reread = await readBrief(hadesHome, root, brief.judgmentId, nowFn());
      const storedSection = (reread.status === "found" ? reread.brief.ward : undefined) ?? section;
      return renderStoredPage({
        mode: "judgment",
        judgmentId: brief.judgmentId,
        target: brief.target,
        head,
        storedAt: storedSection.wardedAt,
        fromStore: false,
        osvMode: storedSection.osvMode,
        scanners: storedSection.scanners,
        counts: storedSection.counts,
        configFilesIgnored: storedSection.configFilesIgnored,
        allFindings: storedSection.findings as Finding[],
        layout: storedSection.layout,
        warnings: storedSection.warnings,
        incomplete: storedSection.incomplete,
        pending: storedSection.pending ?? [],
        layoutVersion: storedSection.layoutVersion,
        page: 1,
        via: "ward",
        repo: root,
      });
    } finally {
      if (snap) {
        const warn = await removeSnapshot(snap);
        void warn;
      }
    }
  }

  // Whole-repo scanning call.
  if (head === null) {
    const osvRaw = osvModeFromEnv(env);
    const osvMode = osvRaw === "invalid" ? "online" : (osvRaw as "online" | "offline" | "off");
    const runs: ScannerRun[] = (["gitleaks", "opengrep", "osv"] as ScannerName[]).map((s) => ({
      scanner: s,
      status: input.scanners !== undefined && !input.scanners.includes(s) ? ("notRequested" as const) : ("nothingToScan" as const),
      durationMs: 0,
      findings: 0,
      ...(s === "osv" ? { osvMode } : {}),
    }));
    const counts: ScanCounts = { filesScanned: 0, bytesScanned: 0, secretFilesInPlace: 0, skipped: {} };
    const storedAt = new Date(nowFn()).toISOString();
    const layout: { from: number; to: number }[] = [];
    const warnings: string[] = [];
    const saved = await saveWarding(
      hadesHome,
      root,
      {
        head,
        createdAt: storedAt,
        osvMode,
        scanners: runs,
        counts,
        configFilesIgnored: { paths: [], more: 0 },
        findings: [],
        layout,
        warnings,
        incomplete: false,
        pending: [],
        layoutVersion: 1,
      },
      nowFn(),
      signal,
    ).catch((error: unknown) => {
      if (error instanceof HadesAbortError) throw error;
      return null;
    });
    return renderStoredPage({
      mode: "repo",
      wardId: saved?.wardId ?? null,
      head,
      storedAt,
      fromStore: false,
      osvMode,
      scanners: runs,
      counts,
      configFilesIgnored: { paths: [], more: 0 },
      allFindings: [],
      layout,
      warnings: saved === null ? ["the Warding report could not be saved; later pages are not available"] : warnings,
      incomplete: false,
      pending: [],
      layoutVersion: 1,
      page: 1,
      via: "ward",
      repo: root,
    });
  }

  const plan = await buildWholeRepoPlan(root, head, signal);
  throwIfAborted(signal);
  let snap2: ScanSnapshot | undefined;
  try {
    snap2 = await createSnapshot();
    const skipped: Partial<Record<SkipReason, number>> = {};
    mergeSkipped(skipped, plan.skipped);
    let filesScanned = 0;
    let bytesScanned = 0;
    for (const entry of plan.entries) {
      throwIfAborted(signal);
      if (!entry.content) continue;
      const written = await writeSnapshotFile(snap2, entry.path, entry.content);
      if (!written.ok) {
        skipped[written.reason] = (skipped[written.reason] ?? 0) + 1;
        continue;
      }
      filesScanned += 1;
      bytesScanned += entry.content.length;
    }
    deps.onProgress?.({ kind: "snapshot", files: filesScanned });
    const secretCheck = await checkSecretFiles(root, plan.secretFiles, {
      uncommitted: false,
      ...(signal ? { signal } : {}),
    });
    mergeSkipped(skipped, secretCheck.skipped);
    const extraWarnings = [...plan.warnings, ...secretCheck.warnings];
    const osvRaw = osvModeFromEnv(env);
    const osvMode = osvRaw === "invalid" ? "online" : (osvRaw as "online" | "offline" | "off");
    const { runs, findings: raw, warnings: runWarnings, pending: runPending } = await runScanners(plan, snap2, {
      requested: input.scanners,
      timeoutSeconds: input.timeoutSeconds,
      ...(osvRaw !== "invalid" ? { osvMode } : {}),
      repoRoot: root,
      hadesHome,
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
      ...(deps.downloadWaitMs !== undefined ? { downloadWaitMs: deps.downloadWaitMs } : {}),
      ...(deps.manifests !== undefined ? { manifests: deps.manifests } : {}),
      ...(signal ? { signal } : {}),
      ...(deps.exec ? { exec: deps.exec } : {}),
      ...(deps.detect ? { detect: deps.detect } : {}),
      ...(deps.resolve ? { resolve: deps.resolve } : {}),
      ...(env ? { env } : {}),
      ...(deps.rulePackDir ? { rulePackDir: deps.rulePackDir } : {}),
      ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
      redactor,
      eligibleSecretFiles: secretCheck.eligible,
    });
    const secretMap = new Map(secretCheck.eligible.map((s: EligibleSecretFile) => [s.abs, s.path]));
    const planPaths = new Set([...plan.entries.map((e) => e.path), ...secretCheck.eligible.map((s) => s.path)]);
    const built = buildFindings(raw, { srcDir: snap2.src, secretFiles: secretMap, planPaths, redactor });
    const layout = computeLayoutFor(built.findings, "repo");
    const counts: ScanCounts = {
      filesScanned,
      bytesScanned,
      secretFilesInPlace: secretCheck.eligible.length,
      skipped,
    };
    const storedAt = new Date(nowFn()).toISOString();
    const warnings = [...extraWarnings, ...runWarnings, ...built.warnings];
    const incomplete = plan.incomplete || built.incomplete;
    let wardId: string | null = null;
    try {
      const saved = await saveWarding(
        hadesHome,
        root,
        {
          head,
          createdAt: storedAt,
          osvMode,
          scanners: runs,
          counts,
          configFilesIgnored: plan.configFilesIgnored,
          findings: built.findings,
          layout,
          warnings,
          incomplete,
          pending: runPending,
          layoutVersion: 1,
        },
        nowFn(),
        signal,
      );
      wardId = saved.wardId;
    } catch (error) {
      if (error instanceof HadesAbortError) throw error;
      warnings.push("the Warding report could not be saved; later pages are not available");
    }
    deps.onProgress?.({ kind: "store" });
    // A save failure still returns page 1 with `wardId: null`.
    if (wardId === null) {
      return renderStoredPage({
        mode: "repo",
        wardId: null,
        head,
        storedAt,
        fromStore: false,
        osvMode,
        scanners: runs,
        counts,
        configFilesIgnored: plan.configFilesIgnored,
        allFindings: built.findings,
        layout,
        warnings,
        incomplete,
        pending: runPending,
        layoutVersion: 1,
        page: 1,
        via: "ward",
        repo: root,
        ...(input.scanners !== undefined ? { retryScanners: input.scanners } : {}),
        ...(input.timeoutSeconds !== undefined ? { retryTimeoutSeconds: input.timeoutSeconds } : {}),
      });
    }
    const reread = await readWardingStore(hadesHome, root, wardId);
    const stored = reread.status === "found" ? reread.report : null;
    return renderStoredPage({
      mode: "repo",
      wardId,
      head,
      storedAt: stored?.createdAt ?? storedAt,
      fromStore: false,
      osvMode,
      scanners: stored?.scanners ?? runs,
      counts: stored?.counts ?? counts,
      configFilesIgnored: stored?.configFilesIgnored ?? plan.configFilesIgnored,
      allFindings: (stored?.findings as Finding[] | undefined) ?? built.findings,
      layout: stored?.layout ?? layout,
      warnings: stored?.warnings ?? warnings,
      incomplete: stored?.incomplete ?? incomplete,
      pending: stored?.pending ?? [],
      layoutVersion: stored?.layoutVersion ?? 1,
      page: 1,
      via: "ward",
      repo: root,
      ...(input.scanners !== undefined ? { retryScanners: input.scanners } : {}),
      ...(input.timeoutSeconds !== undefined ? { retryTimeoutSeconds: input.timeoutSeconds } : {}),
    });
  } finally {
    if (snap2) await removeSnapshot(snap2);
  }
}
