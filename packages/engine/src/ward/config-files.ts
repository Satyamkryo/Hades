/**
 * The Repo's own Scanner config files are never used, so a repo cannot
 * silence a Scanner (Requirement 6.10). Matches the last path segment
 * case-insensitively against the known config names at any depth, and
 * every file under a `.semgrep/` folder segment.
 */
const CONFIG_NAMES = new Set([
  ".gitleaks.toml",
  ".gitleaksignore",
  ".semgrepignore",
  ".opengrepignore",
  ".semgrep.yml",
  ".semgrep.yaml",
  "osv-scanner.toml",
  ".osv-scanner.toml",
]);

/** Whether a repo-relative path is a Scanner config file Hades must skip. */
export function isScannerConfigFile(filePath: string): boolean {
  const segments = filePath.split(/[\\/]/);
  for (const segment of segments) {
    if (segment.toLowerCase() === ".semgrep") return true;
  }
  const last = segments[segments.length - 1] ?? "";
  return CONFIG_NAMES.has(last.toLowerCase());
}
