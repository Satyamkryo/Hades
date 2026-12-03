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

/**
 * The binary to run for one Scanner: the trimmed `HADES_*_PATH` value when set,
 * otherwise the program name found on `PATH`. Pure in `env` (no process-wide
 * memo): detection validates `raw` and the resolved run uses that validated
 * path directly; use `resetScannerBinariesForTests` (no-op) in tests.
 */
export function scannerBinary(
  name: ScannerName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = env[SCANNER_ENV_VAR[name]]?.trim() ?? "";
  return raw === "" ? SCANNER_PROGRAM[name] : raw;
}

/** The raw trimmed `HADES_*_PATH` value, or "" when unset or blank. */
export function scannerPathVariable(
  name: ScannerName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env[SCANNER_ENV_VAR[name]]?.trim() ?? "";
}

/** Forget the memoised result so a test can change `HADES_*_PATH`. Kept as a no-op: lookup is pure. */
export function resetScannerBinariesForTests(): void {
  return;
}
