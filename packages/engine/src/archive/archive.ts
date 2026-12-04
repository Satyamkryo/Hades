import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { HadesConfigError } from "../errors.js";
import { defaultHadesHome } from "../home/layout.js";
import { buildPreview, checkPreview, loadPreview, savePreview } from "../confirm/preview-store.js";
import { readArchiveInputs, type ArchiveInputs } from "./inputs.js";
import { buildSteeringFile } from "./steering.js";
import { validateRepo } from "../repo/validate.js";
import {
  ARCHIVE_FILES,
  archiveAbsPath,
  assertSafeArchivePaths,
  clearArchiveRecord,
  markerFor,
  readArchiveRecord,
  removeRecordedDirs,
  sha256Hex,
  writeArchiveFile,
  writeArchiveRecord,
  type ArchiveFileKind,
} from "./files.js";

export type ArchiveFileAction = "create" | "update" | "unchanged";

export interface ArchiveFilePreview {
  /** Repo-relative path with `/` separators. */
  path: string;
  action: ArchiveFileAction;
  /** The full new content. */
  content: string;
  /** For `update`: whether the file on disk changed since Hades last wrote it (Requirement 11.2). */
  editedSinceWrite?: boolean;
}

export interface StoredArchiveFile {
  path: string;
  action: ArchiveFileAction;
  content: string;
  /** SHA-256 of what is on disk now, `null` when the file is absent. */
  diskHash: string | null;
}

/** A stored file with its preview-only flag attached (the flag is never hashed). */
interface BuiltArchiveFile extends StoredArchiveFile {
  editedSinceWrite?: boolean;
}

export interface StoredArchiveContent {
  repo: string;
  head: string | null;
  builtAt: string;
  files: StoredArchiveFile[];
}

export type ArchivePreviewResult =
  | { empty: true; reason: string }
  | {
      empty: false;
      previewId: string;
      expiresAt: string;
      headSha: string | null;
      builtAt: string;
      files: ArchiveFilePreview[];
      inputs: ArchiveInputs["inputs"];
      warnings: string[];
      gitNote: string;
      surfaces: string;
    };

/** The Archive files will show up in `git status`; committing them is the user's choice (Requirement 12.2). */
export const ARCHIVE_GIT_NOTE =
  "The Archive files will show up in git status as new or changed files. Committing them, and so sharing them with everyone who clones the Repo, is your choice.";

/** Which surfaces load the Archive files. The Hook file is not written yet: hooks are paused after the spike. */
export const ARCHIVE_SURFACES_NOTE =
  "Kiro IDE and Kiro CLI V3 load the Steering file. The Hook file is not written yet: hooks are paused after the spike, so nothing warns on edit yet.";

/** Folders the Archive creates when missing, repo-relative. */
function archiveParentDirs(): string[] {
  const dirs = new Set<string>([".kiro"]);
  for (const file of ARCHIVE_FILES) {
    const parent = file.relPath.split("/").slice(0, -1).join("/");
    if (parent !== "") dirs.add(parent);
  }
  return [...dirs];
}

function contentForKind(kind: ArchiveFileKind, inputs: ArchiveInputs): string {
  switch (kind) {
    case "steering":
      return buildSteeringFile(inputs).content;
    case "hook":
      throw new HadesConfigError("the Hook file is not written yet: hooks are paused after the spike.");
  }
}

function kindForPath(relPath: string): ArchiveFileKind {
  const found = ARCHIVE_FILES.find((f) => f.relPath === relPath);
  if (found === undefined) throw new HadesConfigError(`unknown Archive file: ${relPath}`);
  return found.kind;
}

function isEmptyInputs(inputs: ArchiveInputs): boolean {
  return (
    inputs.haunted.length === 0 &&
    inputs.escaped.length === 0 &&
    inputs.themes.length === 0 &&
    inputs.warding.findings.length === 0 &&
    inputs.warding.gitleaksCount === 0
  );
}

/** The exact bytes each Archive file would hold, with actions and on-disk hashes. */
async function buildStoredFiles(
  root: string,
  hadesHome: string,
  inputs: ArchiveInputs,
): Promise<BuiltArchiveFile[]> {
  const record = await readArchiveRecord(hadesHome, root);
  const files: StoredArchiveFile[] = [];
  for (const file of ARCHIVE_FILES) {
    const abs = archiveAbsPath(root, file.relPath);
    const content = contentForKind(file.kind, inputs);
    let disk: Buffer | null = null;
    try {
      disk = await readFile(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new HadesConfigError(`could not read the Archive file ${file.relPath}`);
      }
    }
    if (disk !== null && !disk.toString("utf8").includes(markerFor(file.kind))) {
      throw new HadesConfigError(`${file.relPath}: Hades will not change a file it did not write.`);
    }
    const diskHash = disk === null ? null : sha256Hex(disk);
    const action: ArchiveFileAction =
      disk === null ? "create" : disk.toString("utf8") === content ? "unchanged" : "update";
    const recordedHash = record?.files[file.kind]?.hash;
    files.push({
      path: file.relPath,
      action,
      content,
      diskHash,
      ...(action === "update" ? { editedSinceWrite: recordedHash === undefined || recordedHash !== diskHash } : {}),
    });
  }
  return files;
}

/**
 * Preview the Archive write: the exact content of each Archive file, its
 * action, and whether it changed since Hades last wrote it. Changes nothing
 * outside Hades home; its only write is the Stored preview (Requirement 3.2).
 */
export async function archivePreview(
  repo: string,
  opts: { hadesHome?: string } = {},
): Promise<ArchivePreviewResult> {
  const hadesHome = opts.hadesHome ?? defaultHadesHome();
  const validated = await validateRepo(repo);
  const root = validated.repo;
  assertSafeArchivePaths(root);
  const inputs = await readArchiveInputs(root, { hadesHome });
  if (isEmptyInputs(inputs)) {
    return {
      empty: true,
      reason: "the Repo has no haunted files, escaped souls, recurring Omen themes or open Warding findings; nothing to write",
    };
  }
  const builtAt = new Date().toISOString();
  inputs.builtAt = builtAt;
  const built = await buildStoredFiles(root, hadesHome, inputs);
  const files: StoredArchiveFile[] = built.map((f) => ({ path: f.path, action: f.action, content: f.content, diskHash: f.diskHash }));
  const content: StoredArchiveContent = { repo: root, head: inputs.head, builtAt, files };
  const stored = buildPreview(content, builtAt);
  await savePreview(hadesHome, root, stored);
  return {
    empty: false,
    previewId: stored.previewId,
    expiresAt: stored.expiresAt,
    headSha: inputs.head,
    builtAt,
    files: built.map((f) => ({
      path: f.path,
      action: f.action,
      content: f.content,
      ...(f.editedSinceWrite !== undefined ? { editedSinceWrite: f.editedSinceWrite } : {}),
    })),
    inputs: inputs.inputs,
    warnings: inputs.warnings,
    gitNote: ARCHIVE_GIT_NOTE,
    surfaces: ARCHIVE_SURFACES_NOTE,
  };
}

function isStoredArchiveContent(value: unknown): value is StoredArchiveContent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["repo"] === "string" &&
    (typeof candidate["head"] === "string" || candidate["head"] === null) &&
    typeof candidate["builtAt"] === "string" &&
    Array.isArray(candidate["files"])
  );
}

/** One plain sentence saying what changed between the preview and now. */
function describePreviewMismatch(stored: StoredArchiveContent, rebuilt: StoredArchiveContent): string {
  if (stored.head !== rebuilt.head) return "the Repo HEAD moved since the preview; preview again with archive_preview";
  if (stored.files.length !== rebuilt.files.length) {
    return "the Archive data changed since the preview; preview again with archive_preview";
  }
  for (const file of rebuilt.files) {
    const before = stored.files.find((f) => f.path === file.path);
    if (before === undefined || before.diskHash !== file.diskHash) {
      return "an Archive file changed on disk since the preview; preview again with archive_preview";
    }
    if (before.content !== file.content || before.action !== file.action) {
      return "the Archive data changed since the preview; preview again with archive_preview";
    }
  }
  return "the preview no longer matches the current data; preview again with archive_preview";
}

/**
 * Write exactly the Stored preview's content, byte for byte (Requirement 3.6):
 * the check rebuilds the Preview from current data with the Stored preview's
 * build time and refuses on any difference (Requirement 3.5).
 */
export async function archiveWrite(
  repo: string,
  previewId: string,
  confirm: boolean,
  opts: { hadesHome?: string } = {},
): Promise<{ written: string[]; warnings: string[] }> {
  if (confirm !== true) {
    throw new HadesConfigError("archive_write writes nothing without confirm: true and the previewId from archive_preview.");
  }
  const hadesHome = opts.hadesHome ?? defaultHadesHome();
  const validated = await validateRepo(repo);
  const root = validated.repo;
  const loaded = await loadPreview(hadesHome, root, previewId);
  if (loaded.status !== "found" || !isStoredArchiveContent(loaded.preview.content)) {
    throw new HadesConfigError("the preview is unknown or expired; call archive_preview again.");
  }
  const stored = loaded.preview.content;
  // A tampered preview could name files outside the Archive: check every
  // stored file path against ARCHIVE_FILES before any write.
  for (const file of stored.files) {
    if (ARCHIVE_FILES.every((f) => f.relPath !== file.path)) {
      throw new HadesConfigError("the preview names a file Hades never writes; call archive_preview again.");
    }
  }
  const fresh = await readArchiveInputs(root, { hadesHome });
  fresh.builtAt = loaded.preview.builtAt;
  const rebuiltBuilt = await buildStoredFiles(root, hadesHome, fresh);
  const rebuilt: StoredArchiveContent = {
    repo: root,
    head: fresh.head,
    builtAt: loaded.preview.builtAt,
    files: rebuiltBuilt.map((f) => ({ path: f.path, action: f.action, content: f.content, diskHash: f.diskHash })),
  };
  if (!checkPreview(loaded.preview, rebuilt).ok) {
    throw new HadesConfigError(describePreviewMismatch(stored, rebuilt));
  }
  assertSafeArchivePaths(root);
  const candidates = archiveParentDirs();
  const missingBefore = candidates.filter((d) => !existsSync(archiveAbsPath(root, d)));
  for (const file of stored.files) {
    const abs = archiveAbsPath(root, file.path);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeArchiveFile(abs, file.content);
  }
  const createdNow = missingBefore.filter((d) => existsSync(archiveAbsPath(root, d)));
  const previous = await readArchiveRecord(hadesHome, root);
  const createdDirs = [...(previous?.createdDirs ?? [])];
  for (const dir of createdNow) {
    if (!createdDirs.includes(dir)) createdDirs.push(dir);
  }
  const hashes: Record<string, { hash: string }> = { ...(previous?.files ?? {}) };
  for (const file of stored.files) {
    hashes[kindForPath(file.path)] = { hash: sha256Hex(Buffer.from(file.content, "utf8")) };
  }
  await writeArchiveRecord(hadesHome, root, { files: hashes, createdDirs });
  return { written: stored.files.map((f) => f.path), warnings: [] };
}

/**
 * Remove the Archive files and the folders Hades created, leaving the Repo as
 * it was before the first `archive_write` (Requirement 11.3). Refuses,
 * removing nothing, when a file lacks its Marker or recorded hash or differs
 * from it (Requirement 7.3).
 */
export async function archiveRemove(
  repo: string,
  confirm: boolean,
  opts: { hadesHome?: string } = {},
): Promise<{ removed: string[]; warnings: string[] }> {
  if (confirm !== true) {
    throw new HadesConfigError("archive_remove removes nothing without confirm: true.");
  }
  const hadesHome = opts.hadesHome ?? defaultHadesHome();
  const validated = await validateRepo(repo);
  const root = validated.repo;
  assertSafeArchivePaths(root);
  const record = await readArchiveRecord(hadesHome, root);
  const toDelete: { relPath: string; abs: string }[] = [];
  for (const file of ARCHIVE_FILES) {
    const abs = archiveAbsPath(root, file.relPath);
    let disk: Buffer;
    try {
      disk = await readFile(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new HadesConfigError(`could not read the Archive file ${file.relPath}`);
    }
    if (!disk.toString("utf8").includes(markerFor(file.kind))) {
      throw new HadesConfigError(
        `archive_remove refuses ${file.relPath}: Hades will not remove a file it did not write.`,
      );
    }
    const recordedHash = record?.files[file.kind]?.hash;
    if (recordedHash === undefined || sha256Hex(disk) !== recordedHash) {
      throw new HadesConfigError(
        `archive_remove refuses ${file.relPath}: it changed since Hades wrote it, so nothing was removed. Undo your edits, run archive_preview and archive_write to take Hades's version back, or delete the file yourself.`,
      );
    }
    toDelete.push({ relPath: file.relPath, abs });
  }
  for (const file of toDelete) {
    await rm(file.abs, { force: true });
  }
  await removeRecordedDirs(root, record?.createdDirs ?? []);
  await clearArchiveRecord(hadesHome, root);
  return { removed: toDelete.map((f) => f.relPath), warnings: [] };
}
