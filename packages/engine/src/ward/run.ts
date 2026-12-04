import { readdirSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { HadesAbortError } from "../errors.js";
import type { ManagedTool, ToolManifest } from "../external-tools/manifest.js";
import { detectScanner, resolveScanner, type ResolvedScanner } from "../runners/detect.js";
import { scannerEnv } from "../runners/env.js";
import { runScanner } from "../runners/exec.js";
import { gitleaksArgs, gitleaksExitStatus, parseGitleaksReport } from "../runners/gitleaks.js";
import {
  hasRulePack,
  opengrepArgs,
  opengrepExitStatus,
  parseOpengrepOutput,
} from "../runners/opengrep.js";
import { OSV_SCAN_FILES, osvArgs, osvExitStatus, osvModeFromEnv, parseOsvOutput } from "../runners/osv.js";
import { rulePackDir as defaultRulePackDir } from "../runners/rule-pack.js";
import type { OsvMode, RawFinding, ScannerExec, ScannerName, ScannerRun } from "../runners/types.js";
import { makeSecretRedactor, type SecretRedactor } from "../secrets/redact.js";
import type { ScanPlan } from "./plan.js";
import { CONFIG_FILES_NOTE } from "./plan.js";
import type { EligibleSecretFile } from "./secret-files.js";
import type { ScanSnapshot } from "./snapshot.js";
import type { WardProgressEvent } from "./types.js";

export { CONFIG_FILES_NOTE };

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 300;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new HadesAbortError();
}

export interface RunScannersOpts {
  requested?: ScannerName[];
  timeoutSeconds?: number;
  osvMode?: OsvMode;
  signal?: AbortSignal;
  exec?: ScannerExec;
  detect?: typeof detectScanner;
  resolve?: typeof resolveScanner;
  repoRoot?: string;
  hadesHome?: string;
  fetch?: typeof fetch;
  downloadWaitMs?: number;
  /** Pinned manifests (tests only; production uses `MANIFESTS`). */
  manifests?: Record<ManagedTool, ToolManifest>;
  env?: NodeJS.ProcessEnv;
  rulePackDir?: string;
  onProgress?: (event: WardProgressEvent) => void;
  redactor?: SecretRedactor;
  eligibleSecretFiles?: EligibleSecretFile[];
}

export interface RunScannersResult {
  runs: ScannerRun[];
  findings: RawFinding[];
  warnings: string[];
  pending: ScannerName[];
}

const ORDER: ScannerName[] = ["gitleaks", "opengrep", "osv"];

function isJsTs(filePath: string): boolean {
  return /\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i.test(filePath);
}

function isOsvFile(filePath: string): boolean {
  const base = filePath.split("/").at(-1) ?? "";
  return (OSV_SCAN_FILES as readonly string[]).includes(base);
}

function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

async function readReportFile(file: string): Promise<{ status: "ok"; text: string } | { status: "oversized" } | { status: "missing" }> {
  try {
    const st = await stat(file);
    if (st.size > MAX_STDOUT_BYTES) return { status: "oversized" };
    return { status: "ok", text: await readFile(file, "utf8") };
  } catch {
    return { status: "missing" };
  }
}

function isInvalidDocumentWarning(warning: string): boolean {
  return (
    warning === "gitleaks report is not JSON" ||
    warning === "gitleaks report did not parse" ||
    warning === "opengrep output is not JSON" ||
    warning === "opengrep output did not parse" ||
    warning === "osv output is not JSON" ||
    warning === "osv output did not parse"
  );
}

function readKnownRuleIds(dir: string): string[] {
  const folders = [dir, path.join(dir, "javascript")];
  const ids: string[] = [];
  for (const folder of folders) {
    let names: string[] = [];
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".yaml")) continue;
      try {
        const text = readFileSync(path.join(folder, name), "utf8");
        const m = /id:\s*(hades\.[A-Za-z0-9_.-]+)/.exec(text);
        if (m) ids.push(m[1]!);
      } catch {
        // ignore one bad rule file here; static tests cover validity
      }
    }
  }
  return ids;
}

/**
 * Run the requested Scanners in order (gitleaks snapshot then in-place
 * files, Opengrep, OSV-Scanner), each with `cwd` `<snap>/work`.
 * Resolution runs first in parallel, so downloads overlap; the Scanners still
 * run one after another. A Scanner still downloading is skipped with a
 * `downloading` status (its download keeps running). A Scanner failure never
 * stops the next.
 */
export async function runScanners(
  plan: ScanPlan,
  snapshot: ScanSnapshot,
  opts: RunScannersOpts = {},
): Promise<RunScannersResult> {
  const exec = opts.exec ?? runScanner;
  const resolve = opts.resolve ?? resolveScanner;
  const env = opts.env ?? process.env;
  const redactor = opts.redactor ?? makeSecretRedactor(env);
  const timeoutSeconds = opts.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const timeoutMs = Math.max(1, Math.floor(timeoutSeconds)) * 1000;
  const requested = new Set(opts.requested ?? (["gitleaks", "opengrep", "osv"] as ScannerName[]));
  // `plan.secretFiles` from the plan builder holds candidates without `abs`;
  // callers that already checked eligibility pass `eligibleSecretFiles`.
  const eligibleFiles: EligibleSecretFile[] =
    opts.eligibleSecretFiles ??
    (plan as unknown as { eligibleSecretFiles?: EligibleSecretFile[] }).eligibleSecretFiles ??
    [];

  let osvMode: OsvMode | "invalid";
  if (opts.osvMode !== undefined) {
    osvMode = opts.osvMode;
  } else {
    osvMode = osvModeFromEnv(env);
  }

  // Downloads are resolved first, in parallel, so they overlap; the Scanners
  // still run one after another. Only requested Scanners that would run are
  // resolved to a Managed copy (never OSV-Scanner with `HADES_OSV_MODE=off`,
  // never a Scanner with nothing to scan).
  const repoRoot = opts.repoRoot ?? process.cwd();
  const toResolve = ORDER.filter((name) => {
    if (!requested.has(name)) return false;
    if (name === "osv" && (osvMode === "off" || osvMode === "invalid")) return false;
    if (name === "gitleaks" && plan.entries.length === 0 && eligibleFiles.length === 0) return false;
    if (name === "opengrep" && !plan.entries.some((e) => isJsTs(e.path))) return false;
    if (name === "osv" && !plan.entries.some((e) => isOsvFile(e.path))) return false;
    return true;
  });
  const toResolveSet = new Set(toResolve);
  const lastDownloadEvent = new Map<ScannerName, number>();
  const resolved = new Map<ScannerName, ResolvedScanner>();
  await Promise.all(
    toResolve.map(async (name) => {
      try {
        resolved.set(
          name,
          await resolve(name, {
            exec,
            env,
            repoRoot,
            ...(opts.hadesHome !== undefined ? { hadesHome: opts.hadesHome } : {}),
            ...(opts.fetch !== undefined ? { fetch: opts.fetch } : {}),
            ...(opts.downloadWaitMs !== undefined ? { downloadWaitMs: opts.downloadWaitMs } : {}),
            ...(opts.manifests !== undefined ? { manifests: opts.manifests } : {}),
            detect: opts.detect,
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
            onProgress: (bytes, total) => {
              const at = Date.now();
              if (at - (lastDownloadEvent.get(name) ?? 0) < 1000) return;
              lastDownloadEvent.set(name, at);
              opts.onProgress?.({ kind: "download", scanner: name, version: "", bytes, total, byOtherProcess: false });
            },
          }),
        );
      } catch (error) {
        if (error instanceof HadesAbortError) throw error;
        resolved.set(name, {
          scanner: name,
          status: "failed",
          message: redactor.text(`could not run ${name}`),
        });
      }
    }),
  );

  const runs: ScannerRun[] = [];
  const findings: RawFinding[] = [];
  const warnings: string[] = [];
  const pending: ScannerName[] = [];
  const gitleaksDeadline = Date.now() + timeoutMs;

  for (const name of ORDER) {
    throwIfAborted(opts.signal);

    if (!requested.has(name)) {
      runs.push({ scanner: name, status: "notRequested", durationMs: 0, findings: 0 });
      continue;
    }

    if (name === "osv") {
      if (osvMode === "off") {
        runs.push({
          scanner: "osv",
          status: "disabled",
          durationMs: 0,
          findings: 0,
          message: "OSV-Scanner is off (HADES_OSV_MODE=off)",
          osvMode: "off",
        });
        continue;
      }
      if (osvMode === "invalid") {
        runs.push({
          scanner: name,
          status: "failed",
          durationMs: 0,
          findings: 0,
          message: redactor.text("HADES_OSV_MODE must be online, offline or off"),
        });
        continue;
      }
    }

    if (!toResolveSet.has(name)) {
      // Skipped before resolve: nothing to scan for this Scanner.
      runs.push({
        scanner: name,
        status: "nothingToScan",
        durationMs: 0,
        findings: 0,
        ...(name === "osv" ? { osvMode: osvMode as OsvMode } : {}),
      });
      continue;
    }

    const detection = resolved.get(name);
    if (detection?.status === "downloading") {
      pending.push(name);
      runs.push({
        scanner: name,
        status: "downloading",
        ...(detection.version !== undefined ? { version: detection.version } : {}),
        durationMs: 0,
        findings: 0,
        source: "managed",
        download: detection.download!,
      });
      opts.onProgress?.({
        kind: "download",
        scanner: name,
        version: detection.version ?? "",
        bytes: detection.download!.bytes,
        total: detection.download!.total,
        byOtherProcess: detection.download!.byOtherProcess,
      });
      continue;
    }
    if (detection === undefined || detection.status !== "found") {
      const status =
        detection?.status === "notInstalled"
          ? "notInstalled"
          : detection?.status === "tooOld"
            ? "tooOld"
            : "failed";
      runs.push({
        scanner: name,
        status,
        ...(detection?.version !== undefined ? { version: detection.version } : {}),
        durationMs: 0,
        findings: 0,
        ...(detection?.source !== undefined ? { source: detection.source } : {}),
        ...(detection?.pathTooOld !== undefined ? { pathTooOld: detection.pathTooOld } : {}),
        ...(detection?.message !== undefined ? { message: redactor.text(detection.message) } : {}),
        ...(detection?.installHint !== undefined ? { installHint: detection.installHint } : {}),
        ...(name === "osv" && osvMode !== "invalid" ? { osvMode } : {}),
      });
      continue;
    }
    const version = detection.version;
    const binary = detection.program!;
    const source = detection.source;
    const downloaded = detection.downloaded;
    const pathTooOld = detection.pathTooOld;
    const runSource = {
      version,
      ...(source !== undefined ? { source } : {}),
      ...(downloaded !== undefined ? { downloaded } : {}),
      ...(pathTooOld !== undefined ? { pathTooOld } : {}),
    };

    if (name === "gitleaks") {
      const started = Date.now();
      let status: ScannerRun["status"] = "ran";
      let message: string | undefined;
      let count = 0;
      const scanEnv = scannerEnv(env, snapshot.root, {});
      let index = 0;
      const runOne = async (target: string): Promise<void> => {
        throwIfAborted(opts.signal);
        const remainingMs = Math.max(1000, gitleaksDeadline - Date.now());
        const reportPath = path.join(snapshot.out, `gitleaks-${index}.json`);
        index += 1;
        const args = gitleaksArgs(target, {
          reportPath,
          emptyDir: snapshot.empty,
          timeoutSeconds: Math.max(1, Math.floor(remainingMs / 1000)),
        });
        opts.onProgress?.({ kind: "scanner-start", scanner: name });
        const result = await exec(binary, args, {
          cwd: snapshot.work,
          env: scanEnv,
          timeoutMs: remainingMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
          maxStdoutBytes: MAX_STDOUT_BYTES,
        });
        if (result.timedOut) {
          status = "timedOut";
          message = redactor.text(cut(result.stderrTail || "gitleaks timed out", 200));
          return;
        }
        if (result.tooLarge) {
          status = "outputTooLarge";
          message = redactor.text("gitleaks output exceeded 32 MiB");
          return;
        }
        if (result.spawnError !== undefined) {
          status = "failed";
          message = redactor.text(cut(result.spawnError || "gitleaks could not be run", 200));
          return;
        }
        if (gitleaksExitStatus(result.code) !== "success") {
          status = "failed";
          message = redactor.text(cut(result.stderrTail || `gitleaks exited with code ${result.code}`, 200));
          return;
        }
        let report = await readReportFile(reportPath);
        if (report.status === "oversized") {
          status = "outputTooLarge";
          message = redactor.text("gitleaks output exceeded 32 MiB");
          return;
        }
        let jsonText: string;
        if (report.status === "ok") {
          jsonText = report.text;
        } else if (result.stdout.trim() !== "") {
          // Fake Scanner in tests returns JSON on stdout without a report file.
          // Use the stdout fallback only when the executor actually produced
          // the report on stdout.
          jsonText = result.stdout;
        } else {
          status = "failed";
          message = redactor.text("gitleaks report could not be read");
          return;
        }
        const parsed = parseGitleaksReport(jsonText, {
          ...(target !== snapshot.src ? { secretFile: true } : {}),
        });
        if (parsed.warnings.some(isInvalidDocumentWarning)) {
          status = "failed";
          message = redactor.text(cut(parsed.warnings.find(isInvalidDocumentWarning) ?? "gitleaks report did not parse", 200));
          for (const w of parsed.warnings) warnings.push(redactor.text(w));
          return;
        }
        for (const w of parsed.warnings) warnings.push(redactor.text(w));
        if (parsed.dropped > 0) {
          // parseGitleaksReport already warns per dropped record
        }
        findings.push(...parsed.findings);
        count += parsed.findings.length;
        if (result.stderrTail.trim() !== "") {
          const tail = redactor.text(cut(result.stderrTail.trim(), 200));
          if (tail !== "") warnings.push(`gitleaks: ${tail}`);
        }
      };
      try {
        if (plan.entries.length > 0) await runOne(snapshot.src);
        for (const secret of eligibleFiles) {
          if (status !== "ran") break;
          await runOne(secret.abs);
        }
      } catch (error) {
        if (error instanceof HadesAbortError) throw error;
        status = "failed";
        message = redactor.text(cut((error as Error).message, 200));
      }
      const durationMs = Date.now() - started;
      opts.onProgress?.({ kind: "scanner-done", scanner: name, status, findings: count });
      runs.push({
        scanner: name,
        status,
        ...runSource,
        durationMs,
        findings: status === "ran" ? count : 0,
        ...(message !== undefined ? { message } : {}),
      });
      continue;
    }

    if (name === "opengrep") {
      const packDir = opts.rulePackDir ?? defaultRulePackDir();
      if (!hasRulePack(packDir)) {
        runs.push({
          scanner: name,
          status: "failed",
          ...runSource,
          durationMs: 0,
          findings: 0,
          message: redactor.text("the Hades rule pack is missing"),
        });
        continue;
      }
      opts.onProgress?.({ kind: "scanner-start", scanner: name });
      const scanEnv = scannerEnv(env, snapshot.root, {});
      const output = path.join(snapshot.out, "opengrep.json");
      const args = opengrepArgs(packDir, output, snapshot.src);
      let run: ScannerRun;
      try {
        const result = await exec(binary, args, {
          cwd: snapshot.work,
          env: scanEnv,
          timeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
          maxStdoutBytes: MAX_STDOUT_BYTES,
        });
        if (result.timedOut) {
          run = {
            scanner: name,
            status: "timedOut",
            ...runSource,
            durationMs: result.durationMs,
            findings: 0,
            message: redactor.text(cut(result.stderrTail || "opengrep timed out", 200)),
          };
        } else if (result.tooLarge) {
          run = {
            scanner: name,
            status: "outputTooLarge",
            ...runSource,
            durationMs: result.durationMs,
            findings: 0,
            message: redactor.text("opengrep output exceeded 32 MiB"),
          };
        } else if (result.spawnError !== undefined) {
          run = {
            scanner: name,
            status: "failed",
            ...runSource,
            durationMs: result.durationMs,
            findings: 0,
            message: redactor.text(cut(result.spawnError, 200)),
          };
        } else if (opengrepExitStatus(result.code) !== "success") {
          run = {
            scanner: name,
            status: "failed",
            ...runSource,
            durationMs: result.durationMs,
            findings: 0,
            message: redactor.text(cut(result.stderrTail || `opengrep exited with code ${result.code}`, 200)),
          };
        } else {
          const report = await readReportFile(output);
          if (report.status === "oversized") {
            run = {
              scanner: name,
              status: "outputTooLarge",
              ...runSource,
              durationMs: result.durationMs,
              findings: 0,
              message: redactor.text("opengrep output exceeded 32 MiB"),
            };
          } else {
            // Use the stdout fallback only when the executor actually produced
            // the report on stdout.
            const jsonText = report.status === "ok" ? report.text : result.stdout;
            if (report.status === "missing" && result.stdout.trim() === "") {
              run = {
                scanner: name,
                status: "failed",
                ...runSource,
                durationMs: result.durationMs,
                findings: 0,
                message: redactor.text("opengrep report could not be read"),
              };
            } else {
              const knownRuleIds = readKnownRuleIds(packDir);
              const parsed = parseOpengrepOutput(jsonText, { knownRuleIds });
              if (parsed.warnings.some(isInvalidDocumentWarning)) {
                run = {
                  scanner: name,
                  status: "failed",
                  ...runSource,
                  durationMs: result.durationMs,
                  findings: 0,
                  message: redactor.text(cut(parsed.warnings.find(isInvalidDocumentWarning) ?? "opengrep output did not parse", 200)),
                };
                for (const w of parsed.warnings) warnings.push(redactor.text(cut(w, 200)));
              } else {
                for (const w of parsed.warnings) warnings.push(redactor.text(cut(w, 200)));
                findings.push(...parsed.findings);
                run = {
                  scanner: name,
                  status: "ran",
                  ...runSource,
                  durationMs: result.durationMs,
                  findings: parsed.findings.length,
                  ...(result.stderrTail.trim() !== ""
                    ? { message: redactor.text(cut(result.stderrTail.trim(), 200)) }
                    : {}),
                };
                if (result.stderrTail.trim() !== "") warnings.push(`opengrep: ${redactor.text(cut(result.stderrTail.trim(), 200))}`);
              }
            }
          }
        }
      } catch (error) {
        if (error instanceof HadesAbortError) throw error;
        run = {
          scanner: name,
          status: "failed",
          ...runSource,
          durationMs: 0,
          findings: 0,
          message: redactor.text(cut((error as Error).message, 200)),
        };
      }
      opts.onProgress?.({ kind: "scanner-done", scanner: name, status: run.status, findings: run.findings });
      runs.push(run);
      continue;
    }

    // OSV-Scanner.
    opts.onProgress?.({ kind: "scanner-start", scanner: name });
    const scanEnv = scannerEnv(env, snapshot.root, { osvMode: osvMode as OsvMode });
    const args = osvArgs(snapshot.src, osvMode as "online" | "offline");
    let run: ScannerRun;
    try {
      const result = await exec(binary, args, {
        cwd: snapshot.work,
        env: scanEnv,
        timeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
        maxStdoutBytes: MAX_STDOUT_BYTES,
      });
      if (result.timedOut) {
        run = {
          scanner: name,
          status: "timedOut",
          ...runSource,
          durationMs: result.durationMs,
          findings: 0,
          message: redactor.text(cut(result.stderrTail || "osv-scanner timed out", 200)),
          osvMode: osvMode as OsvMode,
        };
      } else if (result.tooLarge) {
        run = {
          scanner: name,
          status: "outputTooLarge",
          ...runSource,
          durationMs: result.durationMs,
          findings: 0,
          message: redactor.text("osv-scanner output exceeded 32 MiB"),
          osvMode: osvMode as OsvMode,
        };
      } else if (result.spawnError !== undefined) {
        run = {
          scanner: name,
          status: "failed",
          ...runSource,
          durationMs: result.durationMs,
          findings: 0,
          message: redactor.text(cut(result.spawnError, 200)),
          osvMode: osvMode as OsvMode,
        };
      } else {
        const exit = osvExitStatus(result.code);
        if (exit === "nothingToScan") {
          run = {
            scanner: name,
            status: "nothingToScan",
            ...runSource,
            durationMs: result.durationMs,
            findings: 0,
            osvMode: osvMode as OsvMode,
          };
        } else if (exit === "failed") {
          run = {
            scanner: name,
            status: "failed",
            ...runSource,
            durationMs: result.durationMs,
            findings: 0,
            message: redactor.text(cut(result.stderrTail || `osv-scanner exited with code ${result.code}`, 200)),
            osvMode: osvMode as OsvMode,
          };
        } else {
          const parsed = parseOsvOutput(result.stdout);
          if (parsed.warnings.some(isInvalidDocumentWarning)) {
            run = {
              scanner: name,
              status: "failed",
              ...runSource,
              durationMs: result.durationMs,
              findings: 0,
              message: redactor.text(cut(parsed.warnings.find(isInvalidDocumentWarning) ?? "osv output did not parse", 200)),
              osvMode: osvMode as OsvMode,
            };
            for (const w of parsed.warnings) warnings.push(redactor.text(w));
          } else {
            for (const w of parsed.warnings) warnings.push(redactor.text(w));
            findings.push(...parsed.findings);
            run = {
              scanner: name,
              status: "ran",
              ...runSource,
              durationMs: result.durationMs,
              findings: parsed.findings.length,
              osvMode: osvMode as OsvMode,
              ...(result.stderrTail.trim() !== ""
                ? { message: redactor.text(cut(result.stderrTail.trim(), 200)) }
                : {}),
            };
            if (result.stderrTail.trim() !== "") warnings.push(`osv-scanner: ${redactor.text(cut(result.stderrTail.trim(), 200))}`);
          }
        }
      }
    } catch (error) {
      if (error instanceof HadesAbortError) throw error;
      run = {
        scanner: name,
        status: "failed",
        ...runSource,
        durationMs: 0,
        findings: 0,
        message: redactor.text(cut((error as Error).message, 200)),
        osvMode: osvMode as OsvMode,
      };
    }
    opts.onProgress?.({ kind: "scanner-done", scanner: name, status: run.status, findings: run.findings });
    runs.push(run);
  }

  return { runs, findings, warnings, pending };
}
