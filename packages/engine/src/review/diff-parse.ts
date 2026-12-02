/** The combined diff output cannot be read (fail closed: nothing is shown). */
export class JudgmentParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgmentParseError";
  }
}

export type FileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "binary"
  | "submodule";
export type LineKind = "added" | "deleted" | "context";

export interface DiffLine {
  kind: LineKind;
  /** Without the leading marker and without a trailing "\r". */
  text: string;
  /** Base-side line number (deleted and context lines). */
  base?: number;
  /** New-side line number (added and context lines). */
  new?: number;
}

export interface Hunk {
  baseStart: number;
  baseLines: number;
  newStart: number;
  newLines: number;
  /** Text after the second "@@" (function context). Untrusted; redact before showing. */
  section: string;
  lines: DiffLine[];
  noNewlineAtEnd?: { base?: true; new?: true };
}

export interface DiffFile {
  /** New-side path ("/" separators); the Base-side path for deleted files. */
  path: string;
  /** Renames and copies. */
  previousPath?: string;
  status: FileStatus;
  /** From numstat; 0 and 0 for binary files. */
  additions: number;
  deletions: number;
  hunks: Hunk[];
  modeChange?: { from: string; to: string };
  submodule?: { from: string | null; to: string | null };
  /** Tracked mode 120000, or an untracked link. */
  symlink?: { target?: string };
  untracked?: true;
  crlf?: true;
  secretOmitted?: true;
  lockfile?: true;
  tooLarge?: { bytes: number };
  /** Host diff without `patch`. */
  patchMissing?: true;
  /** git reported an unmerged path. */
  unmerged?: true;
  /** Untracked Lockfile that was not opened, so its counts are not known. */
  countsUnknown?: true;
  /** Past the file or size limit: listed, no hunks. */
  diffOmitted?: true;
}

/** One raw record of `git diff --raw -z`, joined with its numstat record and patch section(s). */
export interface RawRecord {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  /** The status letter: A, C, D, M, R, T, U or X. */
  status: string;
  path: string;
  previousPath?: string;
  additions: number;
  deletions: number;
  /** numstat said `-` (binary). */
  binaryCounts: boolean;
  /** The patch text of this record: one section, two for a type change (T), none when omitted. */
  sections: string[];
  /** Set by `markSecretRecords`: the sections were dropped before parsing. */
  secret?: true;
}

export interface RawDiff {
  records: RawRecord[];
}

const ZERO_SHA = /^0+$/;

class Cursor {
  pos = 0;
  constructor(readonly text: string) {}
  /** The text up to the next NUL; moves past it. */
  field(what: string): string {
    const end = this.text.indexOf("\0", this.pos);
    if (end < 0) throw new JudgmentParseError(`diff output ended inside ${what}`);
    const value = this.text.slice(this.pos, end);
    this.pos = end + 1;
    return value;
  }
}

/**
 * Split `git diff --raw --numstat -p -z` output into records (see the design): raw records,
 * then the same number of numstat records, then one extra NUL, then the patch, whose sections
 * (split at lines starting `diff --git `) come in the same order. Exact paths come from the
 * raw part. Throws `JudgmentParseError` on any mismatch.
 */
export function splitCombinedDiff(stdout: string): RawDiff {
  if (stdout === "") return { records: [] };
  const cur = new Cursor(stdout);
  const records: RawRecord[] = [];

  while (stdout[cur.pos] === ":") {
    const meta = cur.field("a raw record");
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{4,64}) ([0-9a-f]{4,64}) ([A-Z])(\d*)$/.exec(meta);
    if (m === null) throw new JudgmentParseError("a raw diff record has an unexpected format");
    const status = m[5]!;
    let path = cur.field("a raw record path");
    let previousPath: string | undefined;
    if (status === "R" || status === "C") {
      previousPath = path;
      path = cur.field("a raw record path");
    }
    const record: RawRecord = {
      oldMode: m[1]!,
      newMode: m[2]!,
      oldSha: m[3]!,
      newSha: m[4]!,
      status,
      path,
      additions: 0,
      deletions: 0,
      binaryCounts: false,
      sections: [],
    };
    if (previousPath !== undefined) record.previousPath = previousPath;
    records.push(record);
  }
  if (records.length === 0) throw new JudgmentParseError("the diff output has no raw records");

  for (const record of records) {
    const field = cur.field("a numstat record");
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (m === null) throw new JudgmentParseError("a numstat record has an unexpected format");
    if (m[3] === "") {
      // Renames and copies: the two paths follow as their own fields.
      const oldPath = cur.field("a numstat path");
      const newPath = cur.field("a numstat path");
      if (newPath !== record.path || oldPath !== record.previousPath) {
        throw new JudgmentParseError("numstat records do not match the raw records");
      }
    } else if (m[3] !== record.path) {
      throw new JudgmentParseError("numstat records do not match the raw records");
    }
    if (m[1] === "-" || m[2] === "-") {
      record.binaryCounts = true;
    } else {
      record.additions = Number.parseInt(m[1]!, 10);
      record.deletions = Number.parseInt(m[2]!, 10);
    }
  }

  if (stdout[cur.pos] === "\0") cur.pos += 1; // the extra NUL before the patch
  const patch = stdout.slice(cur.pos);
  const uCount = records.filter((r) => r.status === "U").length;
  if (uCount > 0) {
    // A staged unmerged path prints `* Unmerged path <path>` instead of a `diff --git`
    // section. Strip those notices (one per U record) so unrelated staged edits still parse.
    let noticeCount = 0;
    const cleaned = patch.replace(/(^|\n)\* Unmerged path [^\n]*\n?/g, (_m, prefix: string) => {
      noticeCount += 1;
      return prefix;
    });
    if (noticeCount > 0) {
      if (noticeCount !== uCount) {
        throw new JudgmentParseError(
          `the diff has ${noticeCount} unmerged notices for ${uCount} unmerged files`,
        );
      }
      const sections = cleaned === "" ? [] : splitSections(cleaned);
      const expected = records.reduce((n, r) => n + (r.status === "T" ? 2 : r.status === "U" ? 0 : 1), 0);
      if (sections.length !== expected) {
        throw new JudgmentParseError(
          `the diff has ${sections.length} patch sections for ${records.length} changed files`,
        );
      }
      let next = 0;
      for (const record of records) {
        if (record.status === "U") {
          record.sections = [];
          continue;
        }
        const count = record.status === "T" ? 2 : 1;
        record.sections = sections.slice(next, next + count);
        next += count;
      }
      return { records };
    }
    // No unmerged notice present (hand-written or older shape): fall through to the
    // ordinary validation below so a U with a patch section still parses.
  }
  const sections = splitSections(patch);
  const expected = records.reduce((n, r) => n + (r.status === "T" ? 2 : 1), 0);
  if (sections.length !== expected) {
    throw new JudgmentParseError(
      `the diff has ${sections.length} patch sections for ${records.length} changed files`,
    );
  }
  // A type change (file <-> link) is printed as a delete section followed by a create section.
  let next = 0;
  for (const record of records) {
    const count = record.status === "T" ? 2 : 1;
    record.sections = sections.slice(next, next + count);
    next += count;
  }
  return { records };
}

/** Split a patch at lines that start with `diff --git `. Content lines never do. */
function splitSections(patch: string): string[] {
  if (patch === "") return [];
  if (!patch.startsWith("diff --git ")) {
    throw new JudgmentParseError("the patch does not start with a diff header");
  }
  const sections: string[] = [];
  let start = 0;
  for (;;) {
    // Not a regular expression: "^" would also match after U+2028 inside a content line.
    const next = patch.indexOf("\ndiff --git ", start);
    if (next < 0) {
      sections.push(patch.slice(start));
      return sections;
    }
    sections.push(patch.slice(start, next + 1));
    start = next + 1;
  }
}

// `[\s\S]` instead of `.`: the function context may contain U+2028 or U+2029.
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?([\s\S]*?))?\r?$/;

/**
 * Parse hunk-only text (a GitHub `patch`, an untracked file's synthetic patch, or the hunk part
 * of a git section). Counts are checked against each header; a mismatch throws.
 */
export function parseHunksDetailed(patch: string): { hunks: Hunk[]; crlf: boolean } {
  const hunks: Hunk[] = [];
  let crlf = false;
  if (patch === "") return { hunks, crlf };
  const lines = patch.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  let i = 0;
  while (i < lines.length) {
    const header = HUNK_HEADER.exec(lines[i]!);
    if (header === null) throw new JudgmentParseError("expected a hunk header (@@ ... @@)");
    i += 1;
    const baseStart = Number.parseInt(header[1]!, 10);
    const baseLines = header[2] === undefined ? 1 : Number.parseInt(header[2], 10);
    const newStart = Number.parseInt(header[3]!, 10);
    const newLines = header[4] === undefined ? 1 : Number.parseInt(header[4], 10);
    const hunk: Hunk = {
      baseStart,
      baseLines,
      newStart,
      newLines,
      section: header[5] ?? "",
      lines: [],
    };
    let baseLeft = baseLines;
    let newLeft = newLines;
    let base = baseStart;
    let neu = newStart;

    const noNewline = (): void => {
      const last = hunk.lines[hunk.lines.length - 1];
      if (last === undefined) throw new JudgmentParseError("a no-newline marker has no line before it");
      hunk.noNewlineAtEnd ??= {};
      if (last.kind !== "added") hunk.noNewlineAtEnd.base = true;
      if (last.kind !== "deleted") hunk.noNewlineAtEnd.new = true;
    };

    while (baseLeft > 0 || newLeft > 0) {
      const line = lines[i];
      if (line === undefined) throw new JudgmentParseError("a hunk has fewer lines than its header says");
      i += 1;
      const marker = line.length === 0 ? " " : line[0]!; // an empty line is an empty context line
      if (marker === "\\") {
        noNewline();
        continue;
      }
      let text = line.length === 0 ? "" : line.slice(1);
      if (text.endsWith("\r")) {
        text = text.slice(0, -1);
        crlf = true;
      }
      if (marker === " ") {
        if (baseLeft === 0 || newLeft === 0) throw new JudgmentParseError("a hunk has more lines than its header says");
        hunk.lines.push({ kind: "context", text, base, new: neu });
        base += 1;
        neu += 1;
        baseLeft -= 1;
        newLeft -= 1;
      } else if (marker === "-") {
        if (baseLeft === 0) throw new JudgmentParseError("a hunk has more lines than its header says");
        hunk.lines.push({ kind: "deleted", text, base });
        base += 1;
        baseLeft -= 1;
      } else if (marker === "+") {
        if (newLeft === 0) throw new JudgmentParseError("a hunk has more lines than its header says");
        hunk.lines.push({ kind: "added", text, new: neu });
        neu += 1;
        newLeft -= 1;
      } else {
        throw new JudgmentParseError("a hunk line starts with an unexpected character");
      }
    }
    // A no-newline marker may follow the last line.
    while (i < lines.length && lines[i]!.startsWith("\\")) {
      noNewline();
      i += 1;
    }
    hunks.push(hunk);
  }
  return { hunks, crlf };
}

/** Parse hunk-only text into hunks. */
export function parseHunks(patch: string): Hunk[] {
  return parseHunksDetailed(patch).hunks;
}

/** The part of one git section that starts at its first hunk header ("" when it has none). */
function hunkPart(section: string): { header: string; hunks: string } {
  let start = 0;
  if (!section.startsWith("@@ ")) {
    const found = section.indexOf("\n@@ ");
    if (found < 0) return { header: section, hunks: "" };
    start = found + 1;
  }
  return { header: section.slice(0, start), hunks: section.slice(start) };
}

function statusOf(record: RawRecord): FileStatus {
  switch (record.status) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    default:
      return "modified"; // M, T, U, X
  }
}

function shaOrNull(value: string | undefined): string | null {
  return value !== undefined && /^[0-9a-f]{40}$/.test(value) && !ZERO_SHA.test(value) ? value : null;
}

/** Old and new commit of a submodule change, from the section text, else from the raw SHAs. */
function submoduleChange(record: RawRecord): { from: string | null; to: string | null } {
  const text = record.sections.join("\n");
  const from = /^-Subproject commit ([0-9a-f]{40})/m.exec(text)?.[1];
  const to = /^\+Subproject commit ([0-9a-f]{40})/m.exec(text)?.[1];
  return {
    from: shaOrNull(from ?? (record.oldMode === "160000" ? record.oldSha : undefined)),
    to: shaOrNull(to ?? (record.newMode === "160000" ? record.newSha : undefined)),
  };
}

/** Build the files of a split diff. Records marked `secret` are not parsed at all. */
export function buildDiffFiles(raw: RawDiff): DiffFile[] {
  return raw.records.map((record) => buildFile(record));
}

function buildFile(record: RawRecord): DiffFile {
  const file: DiffFile = {
    path: record.path,
    status: statusOf(record),
    additions: record.additions,
    deletions: record.deletions,
    hunks: [],
  };
  if (record.previousPath !== undefined) file.previousPath = record.previousPath;
  if (record.status === "U") file.unmerged = true;
  if (record.secret === true) {
    file.secretOmitted = true;
    return file;
  }

  if (record.oldMode !== record.newMode && record.oldMode !== "000000" && record.newMode !== "000000") {
    file.modeChange = { from: record.oldMode, to: record.newMode };
  }

  if (record.oldMode === "160000" || record.newMode === "160000") {
    file.status = "submodule";
    file.submodule = submoduleChange(record);
    return file; // no content for a submodule
  }

  let binary = false;
  let crlf = false;
  for (const section of record.sections) {
    const { header, hunks } = hunkPart(section);
    if (/^(Binary files .* differ|GIT binary patch)\r?$/m.test(header)) binary = true;
    if (hunks !== "") {
      const parsed = parseHunksDetailed(hunks);
      file.hunks.push(...parsed.hunks);
      if (parsed.crlf) crlf = true;
    }
  }
  if (binary || record.binaryCounts) {
    file.status = "binary";
    file.hunks = [];
    file.additions = 0;
    file.deletions = 0;
    return file;
  }
  if (crlf) file.crlf = true;

  if (record.oldMode === "120000" || record.newMode === "120000") {
    // A link is shown with its target path and never followed. The target is the text git shows:
    // all added lines for a new link, all deleted lines for a removed link, joined so a
    // multi-line target is complete. No such lines means the target was not preserved.
    const want: LineKind = record.newMode === "120000" ? "added" : "deleted";
    const texts = file.hunks
      .flatMap((h) => h.lines)
      .filter((l) => l.kind === want)
      .map((l) => l.text);
    file.symlink = texts.length === 0 ? {} : { target: texts.join("\n") };
  }
  return file;
}

/** Parse `git diff --raw --numstat -p -z` output into files. */
export function parseCombinedDiff(stdout: string): DiffFile[] {
  return buildDiffFiles(splitCombinedDiff(stdout));
}
