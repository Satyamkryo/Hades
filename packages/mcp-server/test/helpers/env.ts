import { afterEach, beforeEach } from "vitest";

const NAMES = ["HADES_LLM_BASE_URL", "HADES_LLM_API_KEY", "HADES_LLM_MODEL", "GITHUB_TOKEN"] as const;

/** Remove LLM/GitHub secrets for every test and restore them afterwards. */
export function setupCleanEnv(): void {
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = {};
    for (const name of NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const name of NAMES) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}
