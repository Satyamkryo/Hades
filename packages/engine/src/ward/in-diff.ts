/** A hunk line as stored in a Stored brief. */
export interface InDiffLine {
  kind: string;
  text: string;
  base?: number;
  new?: number;
}

/** The Stored brief's hunks for one file (other brief fields are not read). */
export interface InDiffFile {
  path: string;
  status?: string;
  hunks: { lines: InDiffLine[] }[];
  diffOmitted?: boolean;
  patchMissing?: boolean;
  lockfile?: boolean;
}

/** A Finding's location (other Finding fields are not read). */
export interface InDiffFinding {
  file: string;
  lines: [number, number] | null;
}

/**
 * Whether a Finding is in the judged diff (Requirement 16.3): its `lines`
 * overlap at least one New-side Shown line of the same file, and that
 * file's hunks were shown (not `diffOmitted`, `patchMissing`, binary, or a
 * Lockfile without hunks). `lines: null` gives `false`.
 */
export function isInDiff(finding: InDiffFinding, files: InDiffFile[]): boolean {
  if (finding.lines === null) return false;
  const file = files.find((f) => f.path === finding.file);
  if (file === undefined) return false;
  if (file.diffOmitted === true || file.patchMissing === true) return false;
  if (file.status === "binary" || file.status === "submodule") return false;
  const [start, end] = finding.lines;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      // Each shown New-side line is tested against the Finding range, so an
      // enormous range never iterates more than the shown lines.
      if (
        (line.kind === "added" || line.kind === "context") &&
        line.new !== undefined &&
        line.new >= start &&
        line.new <= end
      ) {
        return true;
      }
    }
  }
  return false;
}
