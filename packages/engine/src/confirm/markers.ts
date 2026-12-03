import { JUDGMENT_ID, OMEN_ID } from "../review/ids.js";

/** First line after the front matter of the Steering file (Requirement 4.1). */
export const ARCHIVE_STEERING_MARKER = "<!-- hades-archive:v1 steering -->";
/** The `description` field every hook of the Hook file carries (Requirement 4.1). */
export const ARCHIVE_HOOK_MARKER = "hades-archive:v1 hook";

/** A Cerberus inline comment ends with this line (Requirement 4.1). */
export function buildCommentMarker(judgmentId: string, omenId: string): string {
  return `<!-- hades-cerberus:v1 judgment=${judgmentId} omen=${omenId} -->`;
}

/** A Cerberus review body ends with this line (Requirement 4.1). */
export function buildReviewMarker(judgmentId: string, bodyOmenIds: readonly string[]): string {
  return `<!-- hades-cerberus:v1 judgment=${judgmentId} review body-omens=${bodyOmenIds.join(",")} -->`;
}

export type ParsedMarker =
  | { kind: "archive-steering" }
  | { kind: "archive-hook" }
  | { kind: "cerberus-comment"; judgmentId: string; omenId: string }
  | { kind: "cerberus-review"; judgmentId: string; bodyOmens: string[] }
  | null;

// The id patterns carry `^...$` anchors; strip them before embedding.
const JUDGMENT = JUDGMENT_ID.source.slice(1, -1);
const OMEN = OMEN_ID.source.slice(1, -1);
const COMMENT_RE = new RegExp(`^<!-- hades-cerberus:v1 judgment=(${JUDGMENT}) omen=(${OMEN}) -->$`);
const REVIEW_RE = new RegExp(
  `^<!-- hades-cerberus:v1 judgment=(${JUDGMENT}) review body-omens=((?:${OMEN})(?:,(?:${OMEN}))*|) -->$`,
);

/**
 * Parse one marker line. Only the exact forms with valid ids parse; anything
 * else (including text escaped by `escapeMarkdownText`) gives `null`.
 */
export function parseMarker(line: string): ParsedMarker {
  if (line === ARCHIVE_STEERING_MARKER) return { kind: "archive-steering" };
  if (line === ARCHIVE_HOOK_MARKER) return { kind: "archive-hook" };
  const comment = COMMENT_RE.exec(line);
  if (comment) return { kind: "cerberus-comment", judgmentId: comment[1]!, omenId: comment[2]! };
  const review = REVIEW_RE.exec(line);
  if (review) {
    const ids = review[2]!;
    return { kind: "cerberus-review", judgmentId: review[1]!, bodyOmens: ids === "" ? [] : ids.split(",") };
  }
  return null;
}
