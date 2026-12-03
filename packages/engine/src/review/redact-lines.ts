import type { SecretRedactor } from "../secrets/redact.js";
import type { DiffFile, DiffLine, Hunk } from "./diff-parse.js";

/**
 * Redact diff lines through the Shared redaction helper.
 *
 * Each line's text goes through `redactor.lines()`, so private-key blocks that
 * start or end outside the given lines are handled by the helper. Line count,
 * kinds and numbers never change.
 *
 * Known gap: secrets in an unknown format are not caught.
 */
export function redactLines(lines: DiffLine[], redactor: SecretRedactor): DiffLine[] {
  const texts = redactor.lines(lines.map((line) => line.text));
  return lines.map((line, i) => ({ ...line, text: texts[i]! }));
}

/** Redact every hunk: lines via the helper's line form, and the function context as a whole string. */
export function redactHunks(hunks: Hunk[], redactor: SecretRedactor): Hunk[] {
  return hunks.map((hunk) => ({
    ...hunk,
    section: redactor.text(hunk.section),
    lines: redactLines(hunk.lines, redactor),
  }));
}

/** Redact the text of every file's hunks. Everything else about a file is left as it is. */
export function redactFiles(files: DiffFile[], redactor: SecretRedactor): DiffFile[] {
  return files.map((file) => (file.hunks.length === 0 ? file : { ...file, hunks: redactHunks(file.hunks, redactor) }));
}
