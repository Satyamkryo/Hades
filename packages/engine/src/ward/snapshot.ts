import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isInside } from "../home/inside.js";
import { registerTemp } from "../summon/temp-registry.js";
import type { SkipReason } from "./types.js";

/** Folders of the Scan snapshot, created under `<root>`. */
export interface ScanSnapshot {
  root: string;
  src: string;
  work: string;
  out: string;
  home: string;
  tmp: string;
  empty: string;
}

/** Windows file names that cannot be written (with or without an extension). */
const RESERVED = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

function hasBadSegment(segment: string): boolean {
  if (segment === "" || segment === "." || segment === "..") return true;
  if (segment.includes("\\")) return true;
  // eslint-disable-next-line no-control-regex
  if (/[<>:"|?*\x00-\x1f\x7f]/.test(segment)) return true;
  if (segment.endsWith(" ") || segment.endsWith(".")) return true;
  const base = segment.split(".")[0]!.toUpperCase();
  if (RESERVED.has(base)) return true;
  return false;
}

/**
 * Check a repo-relative path before writing it into the snapshot.
 * Returns the skip reason when it must not be written, else `undefined`.
 */
export function checkSnapshotPath(relPath: string): SkipReason | undefined {
  const segments = relPath.split("/");
  if (segments.some(hasBadSegment)) return "unwritablePath";
  return undefined;
}

/**
 * Create the Scan snapshot: a new `hades-ward-*` folder in the OS temp
 * directory, registered with the temp registry, holding only regular files
 * written by Hades (no links, no `.git`).
 */
export async function createSnapshot(): Promise<ScanSnapshot> {
  const root = await mkdtemp(path.join(os.tmpdir(), "hades-ward-"));
  registerTemp(root);
  const snap: ScanSnapshot = {
    root,
    src: path.join(root, "src"),
    work: path.join(root, "work"),
    out: path.join(root, "out"),
    home: path.join(root, "home"),
    tmp: path.join(root, "tmp"),
    empty: path.join(root, "empty"),
  };
  for (const dir of [snap.src, snap.work, snap.out, snap.home, snap.tmp, snap.empty]) {
    await mkdir(dir, { recursive: true });
  }
  return snap;
}

/**
 * Write one file into the snapshot's `src/` at its repo-relative path.
 * The parent folders are made with `mkdir`; the file is written with flag
 * `wx`, so an existing entry (a case collision on Windows) fails with
 * `EEXIST` and gives `unwritablePath`.
 */
export async function writeSnapshotFile(
  snap: ScanSnapshot,
  relPath: string,
  content: Buffer,
): Promise<{ ok: true } | { ok: false; reason: SkipReason }> {
  if (checkSnapshotPath(relPath) !== undefined) return { ok: false, reason: "unwritablePath" };
  const target = path.join(snap.src, ...relPath.split("/"));
  if (!isInside(snap.src, target) && path.resolve(target) !== path.resolve(snap.src)) {
    return { ok: false, reason: "outsidePath" };
  }
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return { ok: false, reason: "unwritablePath" };
    }
    throw error;
  }
  return { ok: true };
}

/**
 * Remove the snapshot folder. Runs in `finally`, on success, error,
 * timeout and abort. A removal failure is a warning string.
 */
export async function removeSnapshot(snap: ScanSnapshot): Promise<string | undefined> {
  try {
    await rm(snap.root, { recursive: true, force: true, maxRetries: 3 });
    return undefined;
  } catch (error) {
    return `the Scan snapshot could not be removed: ${(error as Error).message}`;
  }
}
