import { parseMarker } from "@hades/engine";
import type { PullComment, PullReview } from "./pull.js";

export interface DedupeResult {
  /** Omen ids already posted for this judgment, to leave out. */
  posted: Set<string>;
  warnings: string[];
  /** Link to an earlier review or comment that already holds Markers for this judgment. */
  earlierUrl?: string;
}

/**
 * Collect Omen ids already posted for this `judgmentId` (Requirement 17.1-17.2):
 * Markers in review comments and reviews count only from the Write token's own
 * user; when `GET /user` failed (`login` is null) Markers from any author
 * count, with one warning.
 */
export function dedupePostedOmens(
  judgmentId: string,
  comments: readonly PullComment[],
  reviews: readonly PullReview[],
  login: string | null,
): DedupeResult {
  const posted = new Set<string>();
  const warnings: string[] = [];
  if (login === null) {
    warnings.push(
      "the token's own user could not be read, so posted Markers from any author count as already posted",
    );
  }
  let earlierUrl: string | undefined;

  const consider = (author: string, body: string, url: string): void => {
    if (login !== null && author !== login) return;
    let found = false;
    for (const line of body.split("\n")) {
      const marker = parseMarker(line.trim());
      if (marker === null) continue;
      if (marker.kind === "cerberus-comment" && marker.judgmentId === judgmentId) {
        posted.add(marker.omenId);
        found = true;
      } else if (marker.kind === "cerberus-review" && marker.judgmentId === judgmentId) {
        for (const id of marker.bodyOmens) posted.add(id);
        found = true;
      }
    }
    if (found && earlierUrl === undefined) earlierUrl = url;
  };

  for (const comment of comments) consider(comment.login, comment.body, comment.url);
  for (const review of reviews) consider(review.login, review.body, review.url);

  return { posted, warnings, ...(earlierUrl !== undefined ? { earlierUrl } : {}) };
}
