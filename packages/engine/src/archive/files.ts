import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { HadesConfigError } from "../errors.js";
import { assertOutsideRepo, canonicalForComparison, isInside } from "../home/inside.js";
import { repoFolder } from "../home/layout.js";
import { writeAtomic } from "../review/verdict-store.js";
import { ARCHIVE_HOOK_MARKER, ARCHIVE_STEERING_MARKER } from "../confirm/markers.js";

export type ArchiveFileKind = "steering" | "hook";

export interface ArchiveFileDef {
  kind: ArchiveFileKind;
  /** Repo-relative path with `/` separators. */
  relPath: string;
}

/**
 * Every file the Archive may write, in one place. The Hook file is paused
 * after the spike (task 1.4 stopped 4.2): adding it back is one line here,
 * plus its content builder in `archive.ts`.
 */
export const ARCHIVE_FILES: ArchiveFileDef[] = [
  { kind: "steering", relPath: ".kiro/steering/hades-archive.md" },
];

export const HOOK_REL_PATH = ".kiro/hooks/hades-archive.json";

/** Repo-relative `relPath` (with `/` separators) as an absolute path under `root`. */
export function archiveAbsPath(root: string, relPath: string): string {
  return path.join(root, ...relPath.split("/"));
}

/** Repo-relative display form of an absolute path under `root`. */
export function archiveRelPath(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

/** The Marker an Archive file of this kind must carry (Requirement 4.1). */
export function markerFor(kind: ArchiveFileKind): string {
  return kind === "steering" ? ARCHIVE_STEERING_MARKER : ARCHIVE_HOOK_MARKER;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Refuse before any Archive change when `.kiro`, an Archive folder or an
 * Archive file is a symbolic link or junction, or resolves outside the Repo
 * root (Requirement 8.3). Every existing component of each checked path must
 * resolve inside the root; a link anywhere in the chain resolves outside.
 */
export function assertSafeArchivePaths(root: string): void {
  const checked = new Set<string>([path.join(root, ".kiro")]);
  for (const file of ARCHIVE_FILES) {
    const abs = archiveAbsPath(root, file.relPath);
    checked.add(path.dirname(abs));
    checked.add(abs);
  }
  const canonicalRoot = canonicalForComparison(root);
  for (const abs of checked) {
    const rel = path.relative(root, abs);
    const parts = rel.split(path.sep).filter((p) => p !== "");
    let cur = root;
    for (const part of parts) {
      cur = path.join(cur, part);
      try {
        lstatSync(cur);
      } catch {
        return; // Does not exist, so neither does anything below it.
      }
      if (!isInside(canonicalRoot, canonicalForComparison(cur))) {
        throw new HadesConfigError(
          `Refusing to change the Archive: ${rel.split(path.sep).join("/")} is a symbolic link or junction, or resolves outside the Repo.`,
        );
      }
    }
  }
}

/**
 * Write an Archive file atomically: a temporary file named
 * `.hades-archive-*.tmp` in the same folder, then a rename. The temp file is
 * removed in `finally` when the rename did not happen (Requirement 8.2).
 */
export async function writeArchiveFile(file: string, text: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.hades-archive-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, text, { encoding: "utf8", flag: "wx" });
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw new HadesConfigError("could not write the Archive files");
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

export interface ArchiveRecord {
  files: Record<string, { hash: string }>;
  /** Repo-relative (`/`) folders Hades created. */
  createdDirs: string[];
}

function isArchiveRecord(value: unknown): value is ArchiveRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["files"] !== "object" || candidate["files"] === null) return false;
  if (!Array.isArray(candidate["createdDirs"])) return false;
  for (const entry of Object.values(candidate["files"] as Record<string, unknown>)) {
    if (typeof entry !== "object" || entry === null || typeof (entry as { hash?: unknown }).hash !== "string") {
      return false;
    }
  }
  return (candidate["createdDirs"] as unknown[]).every((d) => typeof d === "string");
}

function recordFile(hadesHome: string, root: string): string {
  const file = path.join(repoFolder(hadesHome, root), "archive.json");
  assertOutsideRepo(root, file);
  return file;
}

/** The hashes and created folders Hades recorded for this Repo, if any. */
export async function readArchiveRecord(hadesHome: string, root: string): Promise<ArchiveRecord | null> {
  let text: string;
  try {
    text = await readFile(recordFile(hadesHome, root), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isArchiveRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Record the content hash of each written file and the folders Hades created (Requirement 11.4). */
export async function writeArchiveRecord(
  hadesHome: string,
  root: string,
  record: ArchiveRecord,
): Promise<void> {
  const file = recordFile(hadesHome, root);
  await mkdir(path.dirname(file), { recursive: true });
  const saved = await writeAtomic(file, JSON.stringify(record));
  if (!saved) throw new HadesConfigError("could not save the Archive record");
}

/** Clear the record after the files have been removed (Requirement 11.4). */
export async function clearArchiveRecord(hadesHome: string, root: string): Promise<void> {
  await rm(recordFile(hadesHome, root), { force: true }).catch(() => undefined);
}

/** Remove only recorded folders, and only when empty, deepest first (Requirement 8.1). */
export async function removeRecordedDirs(root: string, createdDirs: string[]): Promise<void> {
  const deepestFirst = [...createdDirs].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const dir of deepestFirst) {
    try {
      await rmdir(archiveAbsPath(root, dir));
    } catch {
      // Not empty or not removable: left in place, never forced.
    }
  }
}

/** Make sure the parent folders of an Archive file exist. */
export async function ensureArchiveParentDirs(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
}
