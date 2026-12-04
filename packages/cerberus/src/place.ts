import { parseHunksDetailed } from "@hades/engine";
import type { HostPullFile } from "@hades/engine";

export interface PlaceOmen {
  id: string;
  file: string;
  side: "new" | "base";
  lines: [number, number];
  severity: "critical" | "warning" | "nitpick";
}

export interface PlacedComment {
  omenId: string;
  path: string;
  side: "RIGHT" | "LEFT";
  line: number;
  startLine?: number;
  startSide?: "RIGHT" | "LEFT";
}

export interface BodyOmen {
  omenId: string;
  reason: string;
}

const SEVERITY_RANK = { critical: 0, warning: 1, nitpick: 2 } as const;

/**
 * Place Omens inline against GitHub's own hunks (Requirement 16.4-16.6).
 * An Omen is placed only when its file is in the pull request's file list
 * with a `patch` and every line of its range is in one GitHub hunk on its
 * side. Renamed files use the new name on both sides. At most 50 Omens are
 * placed inline, in verdict order by severity; the rest are Body Omens with
 * the reason "inline limit".
 */
export function placeOmens(
  omens: readonly PlaceOmen[],
  files: readonly HostPullFile[],
): { placed: PlacedComment[]; body: BodyOmen[] } {
  const byPath = new Map<string, HostPullFile>();
  const byOldPath = new Map<string, HostPullFile>();
  for (const file of files) {
    if (!byPath.has(file.path)) byPath.set(file.path, file);
    if (file.previousPath !== undefined && !byOldPath.has(file.previousPath)) {
      byOldPath.set(file.previousPath, file);
    }
  }

  const ordered = omens
    .map((omen, index) => ({ omen, index }))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.omen.severity] - SEVERITY_RANK[b.omen.severity] || a.index - b.index,
    );

  const placed: PlacedComment[] = [];
  const body: BodyOmen[] = [];

  for (const { omen } of ordered) {
    const candidate = placeOne(omen, byPath, byOldPath);
    if (candidate === undefined) {
      // placeOne never returns undefined: it always gives a Body reason.
      // Kept for exhaustiveness.
      body.push({ omenId: omen.id, reason: "the file is not in the pull request" });
      continue;
    }
    if ("reason" in candidate) {
      body.push({ omenId: omen.id, reason: candidate.reason });
      continue;
    }
    if (placed.length >= 50) {
      body.push({ omenId: omen.id, reason: "inline limit" });
      continue;
    }
    placed.push(candidate);
  }

  return { placed, body };
}

function placeOne(
  omen: PlaceOmen,
  byPath: Map<string, HostPullFile>,
  byOldPath: Map<string, HostPullFile>,
): PlacedComment | BodyOmen {
  const file = byPath.get(omen.file) ?? byOldPath.get(omen.file);
  if (file === undefined) {
    return { omenId: omen.id, reason: "the file is not in the pull request" };
  }
  if (file.patch === undefined) {
    return { omenId: omen.id, reason: "the file has no patch in the pull request" };
  }
  let hunks: { baseStart: number; baseLines: number; newStart: number; newLines: number }[];
  try {
    hunks = parseHunksDetailed(file.patch).hunks;
  } catch {
    return { omenId: omen.id, reason: "the file has no readable patch in the pull request" };
  }
  const [start, end] = omen.lines;
  const found =
    omen.side === "new"
      ? hunks.some((h) => h.newLines > 0 && start >= h.newStart && end <= h.newStart + h.newLines - 1)
      : hunks.some(
          (h) => h.baseLines > 0 && start >= h.baseStart && end <= h.baseStart + h.baseLines - 1,
        );
  if (!found) {
    return { omenId: omen.id, reason: "the lines are not in one GitHub hunk" };
  }
  const side = omen.side === "new" ? "RIGHT" : "LEFT";
  if (start === end) {
    return { omenId: omen.id, path: file.path, side, line: end };
  }
  return { omenId: omen.id, path: file.path, side, line: end, startLine: start, startSide: side };
}
