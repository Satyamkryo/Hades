import type { detectScanner, resolveScanner } from "../runners/detect.js";
import type { ManagedTool, ToolManifest } from "../external-tools/manifest.js";
import type {
  OsvMode,
  ScannerExec,
  ScannerName,
  ScannerRun,
  ScannerStatus,
} from "../runners/types.js";
import type { ResolvedTarget } from "../review/types.js";
import type { Finding } from "./finding.js";

/** Why a planned path was skipped, counted in `ScanCounts.skipped`. */
export type SkipReason =
  | "secretFile"
  | "secretFileNotInPlace"
  | "symlink"
  | "submodule"
  | "unmerged"
  | "tooLarge"
  | "binary"
  | "unwritablePath"
  | "outsidePath"
  | "scannerConfig"
  | "changedSinceJudge"
  | "limit";

/** How much a Warding scanned. */
export interface ScanCounts {
  filesScanned: number;
  bytesScanned: number;
  secretFilesInPlace: number;
  skipped: Partial<Record<SkipReason, number>>;
}

/** Input to `ward()`: a new scan, a later page, or a stored-page read. */
export interface WardInput {
  judgmentId?: string;
  scanners?: ScannerName[];
  page?: number;
  wardId?: string;
  timeoutSeconds?: number;
}

/** Injectable dependencies of `ward()` (tests replace git, Scanners, time). */
export interface WardDeps {
  hadesHome?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  onProgress?: (event: WardProgressEvent) => void;
  exec?: ScannerExec;
  detect?: typeof detectScanner;
  resolve?: typeof resolveScanner;
  rulePackDir?: string;
  fetch?: typeof fetch;
  downloadWaitMs?: number;
  /** Pinned manifests (tests only; production uses `MANIFESTS`). */
  manifests?: Record<ManagedTool, ToolManifest>;
}

/** Progress events of a Warding. No path, snippet or secret appears. */
export type WardProgressEvent =
  | { kind: "snapshot"; files: number }
  | { kind: "scanner-start"; scanner: ScannerName }
  | { kind: "scanner-done"; scanner: ScannerName; status: ScannerStatus; findings: number }
  | {
      kind: "download";
      scanner: ScannerName;
      version: string;
      bytes: number;
      total: number;
      byOtherProcess: boolean;
    }
  | { kind: "store" };

/** One rendered page of a Warding (Judgment mode or whole-repo mode). */
export interface WardPage {
  mode: "judgment" | "repo";
  judgmentId?: string;
  wardId?: string | null;
  target?: ResolvedTarget;
  head?: string | null;
  storedAt: string;
  fromStore: boolean;
  osvMode: OsvMode;
  scanners: ScannerRun[];
  counts: ScanCounts;
  configFilesIgnored: { paths: string[]; more: number; note: string };
  totals: {
    byScanner: Record<ScannerName, number>;
    bySeverity: Record<ScannerName, Record<string, number>>;
  };
  page: number;
  pageCount: number;
  findings: Finding[];
  nextPage: { tool: "ward" | "ward_report"; input: Record<string, unknown> } | null;
  warnings: string[];
  incomplete: boolean;
  pending: ScannerName[];
  findingsAdded?: number;
  /** Call `ward` again with the same input (without `page`) after this delay. */
  retry?: { tool: "ward"; input: Record<string, unknown>; afterSeconds: number };
  layoutVersion: number;
  untrustedNotice: string;
}
