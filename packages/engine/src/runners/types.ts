/** One of the scanners Hades can run. */
export type ScannerName = "opengrep" | "gitleaks" | "osv";

/** What happened to one Scanner in one Warding. */
export type ScannerStatus =
  | "ran"
  | "notInstalled"
  | "tooOld"
  | "downloading"
  | "notRequested"
  | "disabled"
  | "nothingToScan"
  | "failed"
  | "timedOut"
  | "outputTooLarge";

/** Where a Scanner run came from. */
export type ScannerSource = "env" | "path" | "managed";

/** OSV-Scanner network mode. */
export type OsvMode = "online" | "offline" | "off";

/** One Scanner's result within a Warding. */
export interface ScannerRun {
  scanner: ScannerName;
  status: ScannerStatus;
  version?: string;
  durationMs: number;
  findings: number;
  message?: string;
  installHint?: string;
  osvMode?: OsvMode;
  source?: ScannerSource;
  downloaded?: boolean;
  pathTooOld?: string;
  download?: { version: string; bytes: number; total: number; byOtherProcess: boolean };
}

/** One parsed Scanner hit before the Finding pipeline (no id yet). */
export interface RawFinding {
  scanner: ScannerName;
  ruleId: string;
  message: string;
  file: string;
  lines: [number, number] | null;
  snippet?: string;
  severity: string | null;
  cwe?: string[];
  package?: { name: string; ecosystem: string; version: string };
  advisories?: string[];
  fixedVersions?: string[];
  secretFile?: true;
}

/** Result of parsing one Scanner's raw JSON output. */
export interface ParsedFindings {
  findings: RawFinding[];
  dropped: number;
  warnings: string[];
}

/** Raw result of running one Scanner program. */
export interface ScannerRunResult {
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  tooLarge: boolean;
  spawnError?: string;
  stdout: string;
  stderrTail: string;
  durationMs: number;
}

/** Run one Scanner program. Never rejects except with HadesAbortError on abort. */
export type ScannerExec = (
  binary: string,
  args: string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    maxStdoutBytes: number;
  },
) => Promise<ScannerRunResult>;
