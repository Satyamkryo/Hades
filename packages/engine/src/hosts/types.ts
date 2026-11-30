
export interface HostPull {
  /** A GitHub pull request (`"pr"`) or a GitLab merge request (`"mr"`, used by the later adapter). */
  kind: "pr" | "mr";
  number: number;
  url: string;
  merged: boolean;
  body: string;
}

export interface HostReviewComment {
  id: number;
  url: string;
  path: string;
  body: string;
  createdAt: string;
}

export interface HostIssue {
  number: number;
  url: string;
  body: string;
}

export type HostResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: "not-found" }
  | { ok: false; kind: "rate-limited"; resetAt?: string }
  | { ok: false; kind: "error"; message: string };

/** The kinds of git host Hades can read. GitLab adds `"gitlab"` later. */
export type HostKind = "github";

/** A recognised repo on a known host. It holds no user name, password, token or port. */
export interface RemoteTarget {
  kind: HostKind;
  /** Lower-case host name, no port, no credentials. */
  host: string;
  /** API base, no trailing slash: https://api.github.com or https://ghe.example/api/v3 */
  baseUrl: string;
  /** Web base (origin): https://github.com or https://ghe.example */
  webUrl: string;
  /** owner/repo on GitHub. */
  project: string;
}

export type ParsedRemote = RemoteTarget | { kind: "local" };

/**
 * Read-only access to one repo on a git host. One instance is bound to one Remote target,
 * so callers never pass an owner, repo or project. There is no write method.
 */
export interface GitHost {
  readonly kind: HostKind;
  /** "GitHub" or "GitHub Enterprise (<host>)", for messages. */
  readonly name: string;
  readonly host: string;
  readonly project: string;
  /** True when requests carry a token. Cached answers are kept apart by this. */
  readonly authenticated?: boolean;
  commitPulls(sha: string): Promise<HostResult<HostPull[]>>;
  reviewComments(pull: number): Promise<HostResult<HostReviewComment[]>>;
  issue(number: number): Promise<HostResult<HostIssue>>;
  commitUrl(sha: string): string;
  pullUrl(number: number): string;
}
