import type { ScannerName } from "./types.js";

export const SCANNER_ENV_VAR: Record<ScannerName, string> = {
  opengrep: "HADES_OPENGREP_PATH",
  gitleaks: "HADES_GITLEAKS_PATH",
  osv: "HADES_OSV_SCANNER_PATH",
};

export const SCANNER_PROGRAM: Record<ScannerName, string> = {
  opengrep: "opengrep",
  gitleaks: "gitleaks",
  osv: "osv-scanner",
};

let memoized: Partial<Record<ScannerName, string>> | undefined;

/**
 * The binary to run for one Scanner: the trimmed `HADES_*_PATH` value when set,
 * otherwise the program name found on `PATH`. Read once per process; use
 * `resetScannerBinariesForTests` in tests.
 */
export function scannerBinary(
  name: ScannerName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const cached = memoized?.[name];
  if (cached !== undefined) return cached;
  const raw = env[SCANNER_ENV_VAR[name]]?.trim() ?? "";
  const binary = raw === "" ? SCANNER_PROGRAM[name] : raw;
  memoized = { ...memoized, [name]: binary };
  return binary;
}

/** The raw trimmed `HADES_*_PATH` value, or "" when unset or blank. */
export function scannerPathVariable(
  name: ScannerName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env[SCANNER_ENV_VAR[name]]?.trim() ?? "";
}

/** Forget the memoised result so a test can change `HADES_*_PATH`. */
export function resetScannerBinariesForTests(): void {
  memoized = undefined;
}
