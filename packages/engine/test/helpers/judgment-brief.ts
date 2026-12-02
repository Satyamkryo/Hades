import type { StoredBriefV1 } from "../../src/review/brief-store.js";
import type { Hunk } from "../../src/review/diff-parse.js";
import type { BriefFile } from "../../src/review/layout.js";
import { createJudgmentId } from "../../src/review/ids.js";

/** One added line whose text makes its JSON about 1 KiB. */
export const LINE_TEXT = "x".repeat(1000);
const LINE_JSON_BYTES = 1035;

/** A hunk of added lines about `kib` KiB in size. */
export function hunkOfKib(kib: number, start = 1): Hunk {
  const n = Math.max(1, Math.round((kib * 1024) / LINE_JSON_BYTES));
  return {
    baseStart: 0, baseLines: 0, newStart: start, newLines: n, section: "",
    lines: Array.from({ length: n }, (_, i) => ({ kind: "added" as const, text: LINE_TEXT, new: start + i })),
  };
}

export interface FileSpec {
  path: string;
  score?: number;
  /** Size of each hunk in KiB. */
  hunks?: number[];
  /** About this many KiB of header (carried by one long Escaped soul subject). */
  headerKib?: number;
  extra?: Partial<BriefFile>;
}

export function briefFile(spec: FileSpec): BriefFile {
  const hunks = (spec.hunks ?? []).map((kib, i) => hunkOfKib(kib, 1 + i * 100_000));
  const subject = spec.headerKib === undefined ? "" : "s".repeat(Math.max(0, Math.round(spec.headerKib * 1024) - 330));
  return {
    path: spec.path,
    status: "modified",
    additions: hunks.reduce((n, h) => n + h.lines.length, 0),
    deletions: 0,
    hunks,
    haunted: { score: spec.score ?? 0, fixes: 0, reverts: 0, escapedCount: subject === "" ? 0 : 1 },
    escapedSouls: subject === "" ? [] : [{ sha: "a".repeat(40), subject, report: "r.json" }],
    relatedTests: [],
    ...spec.extra,
  };
}

/** A Stored brief with no layout yet, for layout and store tests. */
export function makeBrief(repo: string, files: BriefFile[], over: Partial<StoredBriefV1> = {}): StoredBriefV1 {
  const now = Date.now();
  return {
    schemaVersion: 1,
    judgmentId: createJudgmentId(now),
    repo,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 24 * 3600 * 1000).toISOString(),
    headAtCreation: null,
    target: { kind: "uncommitted", baseSide: "4b825dc642cb6eb9a060e54bf8d69288fbee4904", newSide: "working-tree" },
    input: { target: { kind: "uncommitted" } },
    commits: [],
    commitsMore: false,
    files,
    layout: [],
    shown: { shas: [], sources: [], hauntedFiles: [], escapedShas: [] },
    warnings: [],
    incomplete: false,
    ...over,
  };
}
