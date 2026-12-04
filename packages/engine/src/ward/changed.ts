import { throwIfAborted } from "../abort.js";
import type { SecretRedactor } from "../secrets/redact.js";
import type { SkipReason } from "./types.js";

/** A hunk line as stored in a Stored brief. */
export interface ShownLine {
  kind: string;
  text: string;
  base?: number;
  new?: number;
}

/** The Stored brief's hunks for one file (other brief fields are not read). */
export interface ShownFile {
  path: string;
  hunks: { lines: ShownLine[] }[];
}

/** A planned file with its just-read New-side content. */
export interface ChangedEntry {
  path: string;
  content: Buffer;
}

export interface ChangedCheck {
  kept: ChangedEntry[];
  skipped: Partial<Record<SkipReason, number>>;
  warnings: string[];
}

/**
 * Changed-since-`judge` for `uncommitted` and `staged` (Requirement 6.4).
 * For each planned file that has hunks in the Stored brief: normalise CRLF
 * to LF, split into lines, run the helper's `lines()` over them, and compare
 * each New-side Shown line (an `added` or `context` line with a `new`
 * number) with the brief's line text. Any difference, or a Shown line number
 * past the end of the file, skips the file (`changedSinceJudge`) with one
 * warning saying to call `judge` again. Files without shown hunks cannot be
 * compared and are scanned as read.
 */
export function checkChangedSinceJudge(
  entries: ChangedEntry[],
  files: ShownFile[],
  redactor: SecretRedactor,
  signal?: AbortSignal,
): ChangedCheck {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const kept: ChangedEntry[] = [];
  const skipped: Partial<Record<SkipReason, number>> = {};
  let changed = 0;
  for (const entry of entries) {
    throwIfAborted(signal);
    const file = byPath.get(entry.path);
    const shown = shownLines(file);
    if (shown.length === 0) {
      kept.push(entry);
      continue;
    }
    const text = entry.content.toString("utf8").replace(/\r\n/g, "\n");
    const parts = text.split("\n");
    const lineCount = text.endsWith("\n") ? parts.length - 1 : parts.length;
    const redacted = redactor.lines(parts.slice(0, lineCount));
    let differs = false;
    for (const line of shown) {
      const n = line.new ?? 0;
      if (n < 1 || n > lineCount || redacted[n - 1] !== line.text) {
        differs = true;
        break;
      }
    }
    if (differs) {
      skipped["changedSinceJudge"] = (skipped["changedSinceJudge"] ?? 0) + 1;
      changed += 1;
      continue;
    }
    kept.push(entry);
  }
  const warnings =
    changed > 0
      ? ["a file changed since judge and was skipped: call judge again to scan the current version"]
      : [];
  return { kept, skipped, warnings };
}

function shownLines(file: ShownFile | undefined): ShownLine[] {
  if (file === undefined) return [];
  const out: ShownLine[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.kind === "added" || line.kind === "context") && line.new !== undefined) {
        out.push(line);
      }
    }
  }
  return out;
}
