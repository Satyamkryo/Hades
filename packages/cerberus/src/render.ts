import {
  HadesConfigError,
  QUOTED_LABEL,
  agentPrompt,
  buildCommentMarker,
  buildReviewMarker,
  escapeMarkdownText,
  escapedSoul,
  fencedDiff,
  makeSecretRedactor,
  type SecretRedactor,
} from "@hades/engine";
import type { StoredOmen } from "@hades/engine";
import type { BodyOmen, PlacedComment } from "./place.js";

/** Review and comment bodies are at most 60,000 characters (GitHub's limit is 65,536). */
export const CERBERUS_BODY_MAX = 60_000;

const SHOWN_LINE = "Suggested fixes are shown and never applied by Hades.";
const ESCAPED_BADGE = "Escaped soul: the current tests would not catch this bug if it came back.";

export interface RenderBodyOmen {
  omen: StoredOmen;
  reason: string;
}

function redactorFor(redactor?: SecretRedactor): SecretRedactor {
  return redactor ?? makeSecretRedactor(process.env);
}

function esc(redactor: SecretRedactor, value: string): string {
  return escapeMarkdownText(redactor.text(value));
}

/** Cut at a line break with a note, so the result fits `max` characters. */
function cutToFit(text: string, max: number): string {
  if (text.length <= max) return text;
  const note = "\n[truncated to 60,000 characters]";
  const room = max - note.length;
  const head = text.slice(0, room);
  const at = head.lastIndexOf("\n");
  const kept = at > 0 ? head.slice(0, at) : head;
  return `${kept}${note}`;
}

/**
 * One inline comment body (Requirement 16.3): severity, title, the Escaped
 * soul badge when true, the explanation, the echo when present, the suggested
 * fix as a fenced `diff` block when present, the derived "Prompt for AI
 * agent" block in a collapsed section, and the comment Marker last.
 * Untrusted text is redacted, escaped and under the quoted-data label.
 */
export function renderOmenComment(
  judgmentId: string,
  omen: StoredOmen,
  redactor?: SecretRedactor,
): string {
  const red = redactorFor(redactor);
  const lines: string[] = [];
  lines.push(`Hades Omen ${omen.severity}: ${esc(red, omen.title)}`);
  lines.push(`File: ${esc(red, omen.file)} (${omen.side} lines ${omen.lines[0]}-${omen.lines[1]})`);
  lines.push("");
  lines.push(QUOTED_LABEL);
  lines.push(esc(red, omen.explanation));
  if (escapedSoul(omen)) {
    lines.push("");
    lines.push(ESCAPED_BADGE);
  }
  if (omen.echo !== undefined) {
    const echo = omen.echo;
    lines.push("");
    const text = echo.text !== undefined ? esc(red, echo.text) : "";
    lines.push(`Echo (${echo.confidence}): ${text}`.trimEnd());
    if (echo.sourceId !== undefined) {
      lines.push(`Source: ${esc(red, echo.sourceId)}`);
    }
  }
  if (omen.suggestedFix !== undefined) {
    lines.push("");
    lines.push(fencedDiff(red.text(omen.suggestedFix)));
  }
  lines.push("");
  lines.push("<details><summary>Prompt for AI agent</summary>");
  lines.push("");
  lines.push(esc(red, agentPrompt(omen)));
  lines.push("</details>");
  const marker = buildCommentMarker(judgmentId, omen.id);
  const body = cutToFit(lines.join("\n"), CERBERUS_BODY_MAX - marker.length - 1);
  return `${body}\n${marker}`;
}

/**
 * The review body (Requirement 16.2): a title line, the walkthrough summary
 * quoted when present, counts by severity of the Omens in this review, the
 * Body Omens each with severity, title, file and lines and its reason, the
 * shown-never-applied line, the follow-up line when a review already exists,
 * and the review Marker last.
 *
 * The Body Omens list is never truncated: only the summary is cut to fit the
 * character limit. When even the summary-less body does not fit, the preview
 * is refused with a plain error. The Marker lists only the Omens actually
 * shown, which is every Body Omen passed in.
 */
export function renderReviewBody(
  judgmentId: string,
  omens: readonly StoredOmen[],
  bodyOmens: readonly RenderBodyOmen[],
  summary: string | undefined,
  followUp?: string,
  redactor?: SecretRedactor,
): string {
  const red = redactorFor(redactor);
  const counts = { critical: 0, warning: 0, nitpick: 0 };
  for (const omen of omens) counts[omen.severity] += 1;
  const fixed: string[] = [];
  fixed.push("Hades Cerberus review");
  fixed.push("");
  fixed.push(QUOTED_LABEL);
  const middle: string[] = [];
  middle.push(
    `Omens in this review: critical ${counts.critical}, warning ${counts.warning}, nitpick ${counts.nitpick}.`,
  );
  if (bodyOmens.length > 0) {
    middle.push("");
    middle.push(`Body Omens (${bodyOmens.length}):`);
    for (const entry of bodyOmens) {
      const omen = entry.omen;
      middle.push(
        `- [${omen.severity}] ${esc(red, omen.title)} — ${esc(red, omen.file)} lines ${omen.lines[0]}-${omen.lines[1]}: ${esc(red, entry.reason)}`,
      );
    }
  }
  middle.push("");
  middle.push(SHOWN_LINE);
  if (followUp !== undefined && followUp !== "") {
    middle.push("");
    middle.push(esc(red, followUp));
  }
  const marker = buildReviewMarker(
    judgmentId,
    bodyOmens.map((b) => b.omen.id),
  );
  // Exact room for the summary: the joined fixed and middle text, the
  // marker, every joining line break, and the blank line around the summary.
  const fixedText = fixed.join("\n");
  const middleText = middle.join("\n");
  const summaryBudget =
    CERBERUS_BODY_MAX - (fixedText.length + middleText.length + marker.length + fixed.length + middle.length + 2);
  if (summaryBudget < 0) {
    throw new HadesConfigError("the review body does not fit the character limit even without the summary; nothing was posted");
  }
  let summaryPart = "";
  if (summary !== undefined && summary !== "") {
    summaryPart = esc(red, summary);
    if (summaryPart.length > summaryBudget) {
      const note = "\n[summary truncated]";
      const room = summaryBudget - note.length;
      if (room < 0) {
        // Not even the truncation note fits: drop the summary entirely.
        summaryPart = "";
      } else {
        const head = summaryPart.slice(0, room);
        const at = head.lastIndexOf("\n");
        summaryPart = `${at > 0 ? head.slice(0, at) : head}${note}`;
      }
    }
  }
  const lines = [...fixed];
  if (summaryPart !== "") {
    lines.push(summaryPart);
    lines.push("");
  }
  lines.push(...middle);
  return `${lines.join("\n")}\n${marker}`;
}

export interface RenderedReview {
  body: string;
  comments: (PlacedComment & { body: string })[];
}

/**
 * Render a full review from placed and body omens: the review body plus one
 * comment body per placed Omen. `omensById` holds every new Omen by id.
 * The follow-up line goes above the review Marker, inside the character
 * limit, so the Marker stays the last line.
 */
export function renderCerberusReview(
  judgmentId: string,
  omensById: Map<string, StoredOmen>,
  placed: readonly PlacedComment[],
  body: readonly BodyOmen[],
  summary: string | undefined,
  followUp?: string,
  redactor?: SecretRedactor,
): RenderedReview {
  const red = redactorFor(redactor);
  const all: StoredOmen[] = [];
  for (const p of placed) {
    const omen = omensById.get(p.omenId);
    if (omen !== undefined) all.push(omen);
  }
  const bodyEntries: RenderBodyOmen[] = [];
  for (const b of body) {
    const omen = omensById.get(b.omenId);
    if (omen !== undefined) {
      all.push(omen);
      bodyEntries.push({ omen, reason: b.reason });
    }
  }
  const reviewBody = renderReviewBody(judgmentId, all, bodyEntries, summary, followUp, red);
  const comments = placed.flatMap((p) => {
    const omen = omensById.get(p.omenId);
    if (omen === undefined) return [];
    return [{ ...p, body: renderOmenComment(judgmentId, omen, red) }];
  });
  return { body: reviewBody, comments };
}
