import { HadesConfigError } from "@hades/engine";
import type { RemoteTarget } from "@hades/engine";

/**
 * The only place that reads a Write token to send it (Requirement 18.6).
 * `HADES_GITHUB_WRITE_TOKEN` goes only to `https://api.github.com`;
 * `HADES_GITHUB_ENTERPRISE_WRITE_TOKEN` goes only to the Enterprise API base.
 */
export const GITHUB_WRITE_TOKEN = "HADES_GITHUB_WRITE_TOKEN";
export const ENTERPRISE_WRITE_TOKEN = "HADES_GITHUB_ENTERPRISE_WRITE_TOKEN";

/** The exact fine-grained permission the README names (docs only; Hades cannot see a token's type). */
export const WRITE_PERMISSION = "Pull requests: Read and write";

export interface WriteToken {
  token: string;
  /** The variable it came from, for messages and results. Never the value. */
  variable: string;
}

/** "GitHub" or "GitHub Enterprise (<host>)", for every message. */
export function adapterName(target: RemoteTarget): string {
  return target.host === "github.com" ? "GitHub" : `GitHub Enterprise (${target.host})`;
}

/**
 * Pick the Write token for the Repo's host. Refuses with the variable name
 * and the permission it needs when missing (Requirement 18.2).
 */
export function readWriteToken(
  target: RemoteTarget,
  env: NodeJS.ProcessEnv = process.env,
): WriteToken {
  const enterprise = target.host !== "github.com";
  const variable = enterprise ? ENTERPRISE_WRITE_TOKEN : GITHUB_WRITE_TOKEN;
  const token = env[variable]?.trim();
  if (token === undefined || token === "") {
    throw new HadesConfigError(
      `Set ${variable} (${WRITE_PERMISSION} on this repo) to post Cerberus reviews.`,
    );
  }
  return { token, variable };
}
