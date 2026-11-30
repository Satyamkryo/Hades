import type { HostKind } from "./types.js";

/** A git host Hades recognises, with the URLs its API and web pages live at. */
export interface KnownHost {
  kind: HostKind;
  /** Lower-case host name. */
  host: string;
  /** API base, no trailing slash. */
  baseUrl: string;
  /** Web base (origin). */
  webUrl: string;
  enterprise: boolean;
}

export interface HostSettings {
  known: KnownHost[];
  /** Token for this host only, or undefined. Never part of a result. */
  tokenFor(host: string): string | undefined;
  /** All non-blank Host tokens, for redaction. */
  secrets(): string[];
  /** Fixed messages about configuration; they never contain a configured value. */
  warnings: string[];
}

const GITHUB_COM: KnownHost = {
  kind: "github",
  host: "github.com",
  baseUrl: "https://api.github.com",
  webUrl: "https://github.com",
  enterprise: false,
};

const API_URL_VARIABLE = "HADES_GITHUB_API_URL";

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

interface EnterpriseResult {
  entry?: KnownHost;
  warning?: string;
}

/** Read `HADES_GITHUB_API_URL`. The warning is a fixed text: it never repeats the value. */
function readEnterprise(value: string | undefined): EnterpriseResult {
  const raw = nonBlank(value);
  if (raw === undefined) return {};
  const ignored = (reason: string): EnterpriseResult => ({
    warning: `${API_URL_VARIABLE} ignored: ${reason}`,
  });
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return ignored("it is not a valid URL");
  }
  if (url.protocol !== "https:") return ignored("it must use https");
  const apiPath = url.pathname.replace(/\/+$/, "");
  if (apiPath === "") return ignored("it must include a path such as /api/v3");
  if (url.username !== "" || url.password !== "") {
    return ignored("it must not contain a user name or password");
  }
  if (url.search !== "" || url.hash !== "") {
    return ignored("it must not contain a query or a fragment");
  }
  const host = url.hostname.toLowerCase();
  if (host === "github.com" || host === "api.github.com") {
    return {
      warning: `${API_URL_VARIABLE} points at github.com; using the default github.com settings`,
    };
  }
  return {
    entry: {
      kind: "github",
      host,
      baseUrl: `${url.origin}${apiPath}`,
      webUrl: url.origin,
      enterprise: true,
    },
  };
}

/**
 * The one place that reads `HADES_GITHUB_API_URL`, `GITHUB_TOKEN` and
 * `HADES_GITHUB_ENTERPRISE_TOKEN`. No git, no network. Each host gets only its own token:
 * github.com never sees the Enterprise token and the Enterprise host never sees `GITHUB_TOKEN`.
 */
export function readHostSettings(env: NodeJS.ProcessEnv): HostSettings {
  const githubToken = nonBlank(env["GITHUB_TOKEN"]);
  const enterpriseToken = nonBlank(env["HADES_GITHUB_ENTERPRISE_TOKEN"]);
  const { entry, warning } = readEnterprise(env[API_URL_VARIABLE]);
  const known: KnownHost[] = [{ ...GITHUB_COM }];
  if (entry !== undefined) known.push(entry);
  const warnings = warning === undefined ? [] : [warning];

  return {
    known,
    tokenFor(host: string): string | undefined {
      const wanted = host.toLowerCase();
      const match = known.find((k) => k.host === wanted);
      if (match === undefined) return undefined;
      return match.enterprise ? enterpriseToken : githubToken;
    },
    secrets(): string[] {
      return [githubToken, enterpriseToken].filter((t): t is string => t !== undefined);
    },
    warnings,
  };
}
