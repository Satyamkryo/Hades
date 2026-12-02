import { makeSecretFileMatcher } from "../../src/classify/files.js";
import type {
  GitHost,
  HostIssue,
  HostPull,
  HostResult,
  HostReviewComment,
  HostKind,
} from "../../src/hosts/types.js";

export interface FakeHostDataset {
  /** PRs returned for a commit SHA; a missing SHA means no linked PRs. */
  pulls: Record<string, HostPull[]>;
  comments: Record<number, HostReviewComment[]>;
  /** A missing issue number is a 404. */
  issues: Record<number, HostIssue>;
}

export type FakeHostAnswer = "rate-limited" | "not-found" | { error: string };

export interface FakeHostScripts {
  pulls?: Record<string, FakeHostAnswer>;
  comments?: Record<number, FakeHostAnswer>;
  issues?: Record<number, FakeHostAnswer>;
}

const EMPTY_DATASET: FakeHostDataset = { pulls: {}, comments: {}, issues: {} };

function scripted(answer: FakeHostAnswer | undefined): HostResult<never> | undefined {
  if (answer === undefined) {
    return undefined;
  }
  if (answer === "rate-limited") {
    return { ok: false, kind: "rate-limited" };
  }
  if (answer === "not-found") {
    return { ok: false, kind: "not-found" };
  }
  return { ok: false, kind: "error", message: answer.error };
}

export interface FakeHostCalls {
  pulls: string[];
  comments: number[];
  issues: number[];
}

export interface FakeHost {
  host: GitHost;
  calls: FakeHostCalls;
}

/**
 * True for a review comment the real adapter drops before anything sees it: on a Secret file,
 * or with an empty or blank body.
 */
export function isDroppedReviewComment(comment: HostReviewComment): boolean {
  return makeSecretFileMatcher()(comment.path) || comment.body.trim() === "";
}

export interface FakeHostOptions {
  /** Drop Secret-file and blank review comments, as the GitHub adapter does. Default false. */
  dropUnsafeComments?: boolean;
  kind?: HostKind;
  name?: string;
  host?: string;
  project?: string;
  webUrl?: string;
}

/**
 * In-memory GitHost bound to one project, for tests. Answers come from the dataset, overridden by
 * per-SHA/PR/issue scripts, including review comments; every call is recorded in order.
 */
export function createFakeHost(
  dataset: FakeHostDataset = EMPTY_DATASET,
  scripts: FakeHostScripts = {},
  options: FakeHostOptions = {},
): FakeHost {
  const calls: FakeHostCalls = { pulls: [], comments: [], issues: [] };
  const project = options.project ?? "octo/lib";
  const webUrl = options.webUrl ?? "https://github.com";
  const host: GitHost = {
    kind: options.kind ?? "github",
    name: options.name ?? "GitHub",
    host: options.host ?? "github.com",
    project,
    commitPulls: (sha) => {
      calls.pulls.push(sha);
      const forced = scripted(scripts.pulls?.[sha]);
      if (forced !== undefined) return Promise.resolve(forced);
      return Promise.resolve({ ok: true as const, data: dataset.pulls[sha] ?? [] });
    },
    reviewComments: (pull) => {
      calls.comments.push(pull);
      const forced = scripted(scripts.comments?.[pull]);
      if (forced !== undefined) return Promise.resolve(forced);
      const all = dataset.comments[pull] ?? [];
      const data = options.dropUnsafeComments === true ? all.filter((c) => !isDroppedReviewComment(c)) : all;
      return Promise.resolve({ ok: true as const, data });
    },
    issue: (number) => {
      calls.issues.push(number);
      const forced = scripted(scripts.issues?.[number]);
      if (forced !== undefined) return Promise.resolve(forced as HostResult<HostIssue>);
      const found = dataset.issues[number];
      return Promise.resolve(
        found === undefined
          ? { ok: false as const, kind: "not-found" as const }
          : { ok: true as const, data: found },
      );
    },
    // Pull request reads are not scripted here: they answer "not found". Tests of the pull
    // request Target use their own fake.
    pull: () => Promise.resolve({ ok: false as const, kind: "not-found" as const }),
    pullFilesPage: () => Promise.resolve({ ok: false as const, kind: "not-found" as const }),
    commitUrl: (sha) => `${webUrl}/${project}/commit/${sha}`,
    pullUrl: (number) => `${webUrl}/${project}/pull/${number}`,
  };
  return { host, calls };
}
