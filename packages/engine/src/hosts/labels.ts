import { defaultHostBudgetLimit } from "../ask/ask-history.js";
import type { HostSettings } from "./config.js";
import type { ParsedRemote } from "./types.js";

/** The github.com host name. Kept here so host names stay inside `src/hosts/`. */
const GITHUB_COM_HOST = "github.com";

/**
 * Display name of a git host for messages: "GitHub" for github.com, or when no host is known
 * (local-only mode), and "GitHub Enterprise (<host>)" otherwise.
 */
export function hostDisplayName(host?: string): string {
  if (host === undefined || host === GITHUB_COM_HOST) return "GitHub";
  return `GitHub Enterprise (${host})`;
}

/**
 * Host request budget for a Remote target: 100 when that host has its own token, else 30.
 * A local-only repo (no remote, or an unknown host) is budgeted as github.com.
 */
export function remoteHostBudgetLimit(settings: HostSettings, remote: ParsedRemote): number {
  return defaultHostBudgetLimit(settings, remote.kind === "local" ? GITHUB_COM_HOST : remote.host);
}
