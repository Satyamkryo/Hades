import { runGit } from "../git/exec.js";
import type { KnownHost } from "./config.js";
import type { HostKind, ParsedRemote } from "./types.js";

const NAME = /^[A-Za-z0-9_.-]+$/;

/** One path rule per host kind. GitLab adds its own (subgroups) without touching the parser. */
const PROJECT_RULES: Record<HostKind, (parts: string[]) => string | undefined> = {
  github: twoSegments,
};

/** GitHub: exactly `owner/repo`, each of `[A-Za-z0-9_.-]+` and not `.` or `..`. */
function twoSegments(parts: string[]): string | undefined {
  const [owner, repo, ...rest] = parts;
  if (owner === undefined || repo === undefined || rest.length > 0) return undefined;
  for (const part of [owner, repo]) {
    if (!NAME.test(part) || part === "." || part === "..") return undefined;
  }
  return `${owner}/${repo}`;
}

const LOCAL: ParsedRemote = { kind: "local" };

/**
 * A remote on another port is another service. http(s) ports must equal the known web
 * port (443 when none); ssh accepts only the default port 22. No port always matches.
 */
function portMatches(scheme: string, port: string, entry: KnownHost): boolean {
  if (port === "") return true;
  if (scheme === "ssh:") return port === "22";
  const webPort = new URL(entry.webUrl).port;
  return port === (webPort === "" ? "443" : webPort);
}

/**
 * Parse a remote URL against the known hosts. Pure: it reads no environment and runs nothing.
 * Accepts https and http (optional port), `ssh://` (optional port) and scp-style
 * `[user@]host:owner/repo`, each with or without `.git` and a trailing `/`. The host matches
 * case-insensitively. Credentials and ports are never copied; the API and web URLs come from
 * the known host entry. Anything else is `{ kind: "local" }`, never an error or a warning.
 */
export function parseRemote(url: string, known: KnownHost[]): ParsedRemote {
  const trimmed = url.trim();
  if (trimmed === "") return LOCAL;

  let host: string;
  let rawPath: string;
  let port = "";
  let scheme = "";
  if (!trimmed.includes("://")) {
    // scp-style: [user@]host:path. A Windows path such as C:\repo gives the host "C", which is
    // never a known host.
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(trimmed);
    if (scp === null) return LOCAL;
    host = scp[1] ?? "";
    rawPath = scp[2] ?? "";
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return LOCAL;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "ssh:") {
      return LOCAL;
    }
    host = parsed.hostname;
    rawPath = parsed.pathname;
  }

  const wanted = host.toLowerCase();
  const entry = known.find((k) => k.host === wanted);
  if (entry === undefined) return LOCAL;

  const withoutGit = rawPath.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  // Keep empty inner segments so a malformed path such as `octo//lib` is rejected.
  const parts = withoutGit.split("/");
  const project = PROJECT_RULES[entry.kind](parts);
  if (project === undefined) return LOCAL;
  return {
    kind: entry.kind,
    host: entry.host,
    baseUrl: entry.baseUrl,
    webUrl: entry.webUrl,
    project,
  };
}

/**
 * Read the `origin` remote of a repo: one `git remote get-url origin` call. A missing origin
 * means local. The raw URL goes to `parseRemote` and is then dropped.
 */
export async function readRemoteTarget(repo: string, known: KnownHost[]): Promise<ParsedRemote> {
  const result = await runGit(repo, ["remote", "get-url", "origin"], { allowFail: true });
  if (result.code !== 0) return LOCAL;
  return parseRemote(result.stdout.trim(), known);
}
