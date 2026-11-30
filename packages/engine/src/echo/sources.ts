import type { CommitContext } from "../hosts/context.js";
import type { GitHost } from "../hosts/types.js";
import type { HistoryCommit } from "../ask/types.js";

export type SourceKind = "commit-message" | "pr-body" | "review-comment" | "issue-body";

export interface Source {
  id: string;
  kind: SourceKind;
  /** SHA, PR number, issue number or comment id, as a string. */
  ref: string;
  url?: string;
  text: string;
}

/** At most this many review comments become Sources, so the prompt and the cache key stay small. */
export const MAX_REVIEW_SOURCES = 5;

/**
 * Collect the records the echo may quote, in rule order: commit message, PR
 * body, issues ascending, then the first 5 review comments. URLs come only from
 * host responses, except the commit URL, which the host builds.
 */
export function collectSources(
  commit: HistoryCommit,
  ctx: CommitContext | undefined,
  host: GitHost | undefined,
): Source[] {
  const sources: Source[] = [
    {
      id: "commit",
      kind: "commit-message",
      ref: commit.sha,
      url: host?.commitUrl(commit.sha),
      text: commit.message,
    },
  ];
  if (ctx?.pr !== undefined) {
    sources.push({ id: "pr", kind: "pr-body", ref: String(ctx.pr.number), url: ctx.pr.url, text: ctx.pr.body });
  }
  for (const issue of [...(ctx?.issues ?? [])].sort((a, b) => a.number - b.number)) {
    sources.push({
      id: `issue-${issue.number}`,
      kind: "issue-body",
      ref: String(issue.number),
      url: issue.url,
      text: issue.body,
    });
  }
  for (const comment of (ctx?.reviewComments ?? []).slice(0, MAX_REVIEW_SOURCES)) {
    sources.push({
      id: `review-${comment.id}`,
      kind: "review-comment",
      ref: String(comment.id),
      url: comment.url,
      text: comment.body,
    });
  }
  return sources;
}
