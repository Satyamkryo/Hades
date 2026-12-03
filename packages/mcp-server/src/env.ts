const MONITORED = [
  "GITHUB_TOKEN",
  "HADES_GITHUB_ENTERPRISE_TOKEN",
  "HADES_GITHUB_WRITE_TOKEN",
  "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN",
  "HADES_GITHUB_API_URL",
  "HADES_GIT_PATH",
  "HADES_LLM_BASE_URL",
  "HADES_LLM_API_KEY",
  "HADES_LLM_MODEL",
] as const;

const UNEXPANDED = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/**
 * Delete values that are exactly an unexpanded `${VAR}` reference (a Host
 * passing the variable through literally while it is unset, which would
 * otherwise count as "configured"). Logs each cleaned name once to stderr.
 * Mutates `env` in place and returns the cleaned names.
 */
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const cleaned: string[] = [];
  for (const name of MONITORED) {
    const value = env[name];
    if (value !== undefined && UNEXPANDED.test(value)) {
      delete env[name];
      cleaned.push(name);
    }
  }
  for (const name of cleaned) {
    process.stderr.write(`[hades] info ${name} looks unexpanded; ignored\n`);
  }
  return cleaned;
}

/**
 * Non-empty secret values for redaction (`GITHUB_TOKEN`, `HADES_GITHUB_ENTERPRISE_TOKEN`,
 * the two Write tokens, `HADES_LLM_API_KEY`). `HADES_GITHUB_API_URL` and `HADES_GIT_PATH` are
 * watched for unexpanded values but are not secrets, so they are never redacted.
 */
export function secrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const name of [
    "GITHUB_TOKEN",
    "HADES_GITHUB_ENTERPRISE_TOKEN",
    "HADES_GITHUB_WRITE_TOKEN",
    "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN",
    "HADES_LLM_API_KEY",
  ] as const) {
    const value = env[name];
    if (value !== undefined && value !== "") out.push(value);
  }
  return out;
}
