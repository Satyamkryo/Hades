import type { DiffFile, DiffLine, Hunk } from "./diff-parse.js";

/** The string redactor of `makeRedactor(env)`: the same one every other text of a brief goes through. */
export type Redactor = (text: string) => string;
const MASK = "***";
const BEGIN_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const END_KEY = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
/** A line of key material: a base64 body line (the RFC 7468 final line may be short) or a PEM header such as `Proc-Type: 4,ENCRYPTED`. */
const KEY_MATERIAL = /^(?:[A-Za-z0-9+/=]{4,}|(?:Proc-Type|DEK-Info): .*)$/;

/**
 * Whole-string redaction can join lines with its private-key pattern can join lines, which would
 * change line numbers. Judgment redacts line by line instead. Each line's text goes through
 * the given redactor. A line with `-----BEGIN ... PRIVATE KEY-----` starts a key block: that line
 * and every following line up to and including the `-----END ... PRIVATE KEY-----` line (or the
 * end of the hunk) become `***`. An END line with no BEGIN before it in the hunk (a hunk that
 * starts inside a key) is masked together with the lines of key material right before it.
 * Line count, kinds and numbers never change.
 *
 * Known gap: secrets in an unknown format are not caught (Requirement 17.4).
 */
export function redactLines(lines: DiffLine[], redactor: Redactor): DiffLine[] {
  const out: DiffLine[] = [];
  let inBlock = false;
  for (const line of lines) {
    let text: string;
    if (inBlock) {
      text = MASK;
      if (END_KEY.test(line.text)) inBlock = false;
    } else if (BEGIN_KEY.test(line.text)) {
      text = MASK;
      if (!END_KEY.test(line.text)) inBlock = true;
    } else if (END_KEY.test(line.text)) {
      // The hunk started inside a key: mask the key material right above this line too.
      text = MASK;
      for (let i = out.length - 1; i >= 0 && KEY_MATERIAL.test(out[i]!.text); i--) {
        out[i] = { ...out[i]!, text: MASK };
      }
    } else {
      text = redactor(line.text);
    }
    out.push({ ...line, text });
  }
  return out;
}

/** Redact every hunk: lines one by one, and the function context as a whole string. */
export function redactHunks(hunks: Hunk[], redactor: Redactor): Hunk[] {
  return hunks.map((hunk) => ({
    ...hunk,
    section: redactor(hunk.section),
    lines: redactLines(hunk.lines, redactor),
  }));
}

/** Redact the text of every file's hunks. Everything else about a file is left as it is. */
export function redactFiles(files: DiffFile[], redactor: Redactor): DiffFile[] {
  return files.map((file) => (file.hunks.length === 0 ? file : { ...file, hunks: redactHunks(file.hunks, redactor) }));
}
